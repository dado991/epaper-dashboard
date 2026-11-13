/**
 * Restore job orchestrator + in-memory registry.
 *
 * {@link startRestore} drives the full restore engine through its ordered
 * phases and maintains a {@link RestoreJobRecord} the API/GUI poll for progress.
 * It returns a `jobId` immediately and runs the phases asynchronously in the
 * background, updating the in-memory record as it goes.
 *
 * The phase order is fixed (Req 13.3):
 *
 *   validate → transform → snapshot → quiesce → apply → finalize
 *
 * The guiding guarantees (design "Error Handling" invariants):
 *
 * - **Validate before touching anything.** A failing {@link validateArchive}
 *   throws before any live data is read or mutated — the job fails with
 *   `liveDataChanged: false` (Req 11.1, 13.3).
 * - **Always have a rollback point.** The safety snapshot (an `exportBackup` of
 *   the current state written into the Backups_Directory as
 *   `pre-restore-<ts>.zip`) is captured BEFORE the apply phase. If the snapshot
 *   cannot be written, the restore aborts before mutating anything (Req 8.1–8.3).
 * - **liveDataChanged tracks reality.** It flips to `true` only AFTER the apply
 *   transaction resolves/commits, so the job can always truthfully report
 *   whether data changed (Req 12.4).
 * - **Never freeze.** The quiesce gate is lifted and the scheduler resumed in a
 *   `finally`, so no failure can leave the installation frozen (Req 12.1).
 * - **No secrets in events.** The `restore-started` / `restore-completed` /
 *   `restore-failed` trace events carry only phase/outcome text, never a secret
 *   value (Req 13.1–13.2, and the design's trace-event invariant).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { strFromU8, unzipSync } from 'fflate';

import type { DbClient } from '../../db/client.js';
import { recordEvent } from '../events/recorder.js';
import { DecryptionError, decryptPayload, isEncryptionParams } from './crypto.js';
import { exportBackup } from './exportService.js';
import {
  MANIFEST_PATH,
  PAYLOAD_PATH,
  WIDGET_IMAGES_ASSET_DIR,
  type BackupManifest,
  type LogicalData,
} from './format.js';
import { applyRestore } from './importService.js';
import type { RestoreGate } from './restoreGate.js';
import type { StrippedSecretField } from './secrets.js';
import { transformToCurrent, type SkippedItem } from './transform.js';
import { validateArchive } from './validate.js';

/** The ordered phases a restore passes through. */
export type RestorePhase =
  'validate' | 'transform' | 'snapshot' | 'quiesce' | 'apply' | 'finalize' | 'regenerate';

/** Terminal/transient status of a restore job. */
export type RestoreStatus = 'running' | 'completed' | 'failed' | 'needs-confirmation';

/** A single ordered entry in a job's step log. */
export interface RestoreStep {
  /** UTC ISO-8601 timestamp when the step was appended. */
  at: string;
  /** The phase this step belongs to. */
  phase: RestorePhase;
  /** Human-readable, secret-free progress message. */
  message: string;
}

/** The in-memory record describing a single restore's progress and outcome. */
export interface RestoreJobRecord {
  /** Opaque job id (a UUID). */
  id: string;
  /** The phase currently running, or the phase a failure occurred in. */
  phase: RestorePhase;
  /** `running` until the engine reaches a terminal `completed` / `failed`. */
  status: RestoreStatus;
  /** Ordered progress log; each phase appends at least one entry (Req 13.3). */
  steps: RestoreStep[];
  /** A secret-free failure summary, present only when `status === 'failed'`. */
  error?: string;
  /** `false` until the apply transaction commits; truthful always (Req 12.4). */
  liveDataChanged: boolean;
  /** Path of the pre-restore safety snapshot, once it has been written. */
  safetySnapshotPath?: string;
  /**
   * Old-format rows that could not be migrated forward. Non-empty only when an
   * older backup needs a user partial-restore / abort decision; empty for a
   * clean upgrade or a current-version backup.
   */
  skipped?: SkippedItem[];
  /**
   * Widget/field credential pairs the backup had blanked (it was created with
   * `secretMode: 'strip'`). Non-empty => the operator must re-enter those
   * credentials after the restore; the GUI surfaces this on completion.
   */
  strippedSecretFields?: StrippedSecretField[];
}

/**
 * A hook that invalidates all admin sessions so existing cookies no longer
 * authenticate after a successful restore (Req 11.1). May be async; a failure
 * fails the finalize phase like any other.
 */
export type SessionInvalidator = () => void | Promise<void>;

/**
 * A hook that resumes the scheduler after the gate is lifted. The gate itself
 * already no-ops the scheduler's `tick()`; this is the symmetric resume signal
 * invoked alongside `gate.end()` in the `finally` (Req 12.1). May be async.
 */
export type SchedulerResume = () => void | Promise<void>;

/** Dependencies injected into {@link startRestore} (wired in `index.ts`). */
export interface RestoreDeps {
  /** Raw better-sqlite3 handle, for the single synchronous apply transaction. */
  sqlite: Database.Database;
  /** The Drizzle client, used for the safety snapshot export + event recording. */
  db: DbClient;
  /** The shared process-wide quiesce gate. */
  restoreGate: RestoreGate;
  /** Live directory holding widget-image files (`<widgetId>.<ext>`). */
  widgetImageDir: string;
  /** Directory where pre-restore safety snapshots are written (`/data/backups`). */
  backupsDir: string;
  /** Backend `package.json` version, recorded in the safety-snapshot manifest. */
  appVersion: string;
  /** Latest-applied Drizzle migration tag, recorded in the snapshot manifest. */
  schemaMarker: string;
  /** Invalidates admin sessions on success (Req 11.1). */
  invalidateSessions: SessionInvalidator;
  /** Resumes the scheduler in the `finally` alongside `gate.end()` (Req 12.1). */
  resumeScheduler: SchedulerResume;
  /**
   * Regenerates the session-signing secret after a restore. A backup never
   * contains the session secret and the apply wipes `app_config`, so the table
   * is left without one; this re-seeds a fresh random secret so admin sessions
   * are signed with a key that never travelled in any backup. May be async.
   */
  regenerateSessionSecret: SessionSecretRegenerator;
  /**
   * Repopulates the regenerable preview caches (`widget_previews`,
   * `dashboard_previews`) that the apply wiped, so the Widgets/Dashboards lists
   * have thumbnails immediately after a restore (Req 10.7 — "regenerate on
   * demand", here proactively). Runs in the `regenerate` phase AFTER the apply
   * commits; it is best-effort and must never throw (a preview is regenerable,
   * and the restore has already succeeded). Optional: when omitted (e.g. a
   * render service is not wired), the phase is skipped. May be async.
   */
  regeneratePreviews?: PreviewRegenerator;
}

/**
 * A hook that re-renders every widget and dashboard preview after a restore,
 * repopulating the wiped preview caches. Best-effort: it resolves even if some
 * individual previews fail, and the restore does not fail if it rejects.
 */
export type PreviewRegenerator = () => void | Promise<void>;

/**
 * A hook that re-seeds the session-signing secret into the (now-empty)
 * `app_config` table after a restore. Invoked in the finalize phase, after the
 * apply transaction commits. A failure fails finalize like any other.
 */
export type SessionSecretRegenerator = () => void | Promise<void>;

/** The caller-supplied inputs for a restore. */
export interface RestoreInput {
  /** The uploaded Backup_Archive bytes. */
  zip: Buffer;
  /** When true, a missing referenced asset is a warning rather than an error. */
  lenientAssets: boolean;
  /**
   * Passphrase for an `encrypt`-mode backup. Required to decrypt such an
   * archive; ignored for strip/include backups. Never recorded or logged.
   */
  passphrase?: string;
  /**
   * When true, the operator has reviewed the skipped-rows report from an
   * older-format backup and chosen to proceed with a PARTIAL restore (migrate
   * everything mappable, drop the rest). When false (default) and the upgrade
   * would skip rows, the job stops at `needs-confirmation` without mutating
   * anything, so the GUI can present the partial / abort choice.
   */
  confirmPartial?: boolean;
}

/**
 * In-memory registry of restore jobs keyed by jobId. A restore is a rare,
 * operator-driven, single-flight operation (the gate enforces single-flight),
 * so an in-memory map is sufficient — jobs do not need to survive a restart.
 */
const JOBS = new Map<string, RestoreJobRecord>();

/**
 * True from {@link startRestore} until the job's `finally` runs (also after a
 * validation failure or a `needs-confirmation` stop). The gate only becomes
 * active at the quiesce step, so this is what refuses a second restore that
 * was accepted while the first one was still validating or snapshotting.
 */
let restoreRunning = false;

/** Thrown by {@link startRestore} when another restore job is still running. */
export class RestoreAlreadyRunningError extends Error {
  constructor() {
    super('A restore is already in progress');
    this.name = 'RestoreAlreadyRunningError';
  }
}

/**
 * Returns the restore job with the given id, or `undefined` when unknown.
 * Backs the `GET /api/restore/:jobId` status endpoint (Req 13.2).
 */
export function getRestoreJob(jobId: string): RestoreJobRecord | undefined {
  return JOBS.get(jobId);
}

/**
 * Error thrown when {@link validateArchive} reports a failing archive. Carries
 * the (secret-free) validation error messages so the failure summary can
 * explain why the restore was rejected without mutating anything.
 */
class ValidationError extends Error {
  constructor(errors: string[]) {
    super(`Backup validation failed: ${errors.join('; ')}`);
    this.name = 'ValidationError';
  }
}

/** Appends a step-log entry for `phase` with the current timestamp (Req 13.3). */
function step(job: RestoreJobRecord, phase: RestorePhase, message: string): void {
  job.phase = phase;
  job.steps.push({ at: new Date().toISOString(), phase, message });
}

/**
 * Produces a short, secret-free failure summary from an unknown error. We only
 * surface the error message text (the validator/transform/import errors are
 * written to be free of secret values); we never serialize the whole error or
 * any archive contents.
 */
function summarizeError(err: unknown): string {
  if (err instanceof Error && typeof err.message === 'string' && err.message.length > 0) {
    return err.message;
  }
  return 'Restore failed due to an unexpected error.';
}

/**
 * Builds a filesystem-safe pre-restore snapshot filename embedding a UTC
 * timestamp, e.g. `pre-restore-2025-01-02T03-04-05Z.zip`.
 */
function snapshotFileName(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[:.]/g, '-');
  return `pre-restore-${stamp}.zip`;
}

/**
 * Extracts the asset bytes (archive-asset-path → bytes) from the validated
 * archive so {@link applyRestore} can stage them. Only entries under the
 * widget-images asset directory are included; the manifest/data JSON files are
 * not assets. A missing/undecodable zip here would already have failed
 * validation, so this re-unzip is expected to succeed.
 *
 * For an `encrypt`-mode backup the assets live inside the encrypted payload, so
 * we decrypt the inner ZIP first (validation already proved the passphrase is
 * correct, so this cannot fail in practice; a defensive throw guards against a
 * logic error rather than operator input).
 */
function extractAssets(zip: Buffer, passphrase: string | undefined): Map<string, Uint8Array> {
  const assets = new Map<string, Uint8Array>();
  let entries = unzipSync(new Uint8Array(zip));

  // Decrypt into the inner payload entries when the archive is encrypted.
  const manifestBytes = entries[MANIFEST_PATH];
  if (manifestBytes) {
    let manifest: BackupManifest | undefined;
    try {
      manifest = JSON.parse(strFromU8(manifestBytes)) as BackupManifest;
    } catch {
      manifest = undefined;
    }
    if (manifest && (manifest.secretMode === 'encrypt' || manifest.encryption)) {
      if (!isEncryptionParams(manifest.encryption)) {
        throw new DecryptionError('Encrypted backup has malformed encryption parameters.');
      }
      const blob = entries[PAYLOAD_PATH];
      if (!blob) {
        throw new DecryptionError(`Encrypted backup is missing its payload (${PAYLOAD_PATH}).`);
      }
      const innerZip = decryptPayload(blob, manifest.encryption, passphrase ?? '');
      entries = unzipSync(innerZip);
    }
  }

  const prefix = `${WIDGET_IMAGES_ASSET_DIR}/`;
  for (const [archivePath, bytes] of Object.entries(entries)) {
    if (archivePath.startsWith(prefix)) {
      assets.set(archivePath, bytes);
    }
  }
  return assets;
}

/**
 * Runs the full restore pipeline for `job`. Each phase appends a step entry;
 * failures throw and are caught by the single `catch` so the job ends in
 * exactly one terminal status. The `finally` always lifts the gate and resumes
 * the scheduler (Req 12.1).
 */
async function runRestore(
  job: RestoreJobRecord,
  deps: RestoreDeps,
  input: RestoreInput,
): Promise<void> {
  const {
    sqlite,
    db,
    restoreGate,
    widgetImageDir,
    backupsDir,
    appVersion,
    schemaMarker,
    invalidateSessions,
    resumeScheduler,
    regenerateSessionSecret,
    regeneratePreviews,
  } = deps;

  // Record the start of the restore (Req 13.1). Fire-and-forget, no secrets.
  recordEvent(db, { type: 'restore-started', description: 'Restore started' });

  try {
    // ── Phase 1: validate (pure; no live-data access) ──────────────────────
    step(job, 'validate', 'Validating backup archive');
    const result = validateArchive(input.zip, {
      lenientAssets: input.lenientAssets,
      passphrase: input.passphrase,
    });
    if (!result.ok || !result.manifest || !result.data) {
      throw new ValidationError(result.errors.length > 0 ? result.errors : ['archive invalid']);
    }
    for (const warning of result.warnings) {
      step(job, 'validate', `Warning: ${warning}`);
    }
    // Surface stripped credentials up front: a `strip`-mode backup carries no
    // provider secrets, so the operator must re-enter them after restore. We
    // record the list on the job (for the GUI) and log a secret-free summary.
    const stripped = result.manifest.strippedSecretFields ?? [];
    if (stripped.length > 0) {
      job.strippedSecretFields = stripped;
      step(
        job,
        'validate',
        `This backup was created with credentials stripped; ${stripped.length} ` +
          `widget credential(s) must be re-entered after the restore.`,
      );
    }
    step(job, 'validate', 'Backup archive is valid');

    // ── Phase 2: transform to the current format version ────────────────────
    step(job, 'transform', 'Transforming backup to the current format version');
    const fromVersion = result.manifest.backupFormatVersion;
    const transformResult = transformToCurrent(result.data, fromVersion);
    const data: LogicalData = transformResult.data;
    step(job, 'transform', `Backup transformed from format version ${fromVersion}`);

    // When the upgrade had to drop old-format rows it could not migrate, pause
    // for an explicit operator decision BEFORE touching any live data. The job
    // ends (for now) in a non-terminal `needs-confirmation` status carrying the
    // skip report; nothing has been mutated and no snapshot was taken. The GUI
    // re-submits with `confirmPartial: true` to proceed with a partial restore,
    // or the operator abandons the job to abort. A clean upgrade (no skips)
    // falls through and restores transparently.
    if (transformResult.skipped.length > 0 && !input.confirmPartial) {
      job.skipped = transformResult.skipped;
      job.status = 'needs-confirmation';
      step(
        job,
        'transform',
        `Backup is an older format and ${transformResult.skipped.length} item(s) ` +
          `cannot be migrated; awaiting partial-restore confirmation. Live data not changed.`,
      );
      return;
    }
    if (transformResult.skipped.length > 0) {
      job.skipped = transformResult.skipped;
      step(
        job,
        'transform',
        `Proceeding with partial restore; ${transformResult.skipped.length} unmigratable item(s) will be dropped.`,
      );
    }

    // ── Phase 3: safety snapshot of the CURRENT state (Req 8.1–8.3) ─────────
    // Captured before any live mutation. A snapshot failure throws here, so the
    // restore aborts before the apply phase and no live data is touched.
    step(job, 'snapshot', 'Capturing pre-restore safety snapshot');
    await mkdir(backupsDir, { recursive: true });
    const snapshot = await exportBackup(db, { widgetImageDir, appVersion, schemaMarker });
    const snapshotPath = path.join(backupsDir, snapshotFileName(new Date()));
    await writeFile(snapshotPath, snapshot.archive);
    job.safetySnapshotPath = snapshotPath;
    step(job, 'snapshot', `Safety snapshot written to ${snapshotPath}`);

    // ── Phase 4: quiesce — activate the gate so nothing races the apply ─────
    step(job, 'quiesce', 'Pausing scheduled renders and administrative writes');
    restoreGate.begin();
    step(job, 'quiesce', 'Installation quiesced');

    // ── Phase 5: apply the restore transactionally ──────────────────────────
    step(job, 'apply', 'Applying backup to the live installation');
    const assets = extractAssets(input.zip, input.passphrase);
    await applyRestore(sqlite, db, data, assets, { widgetImageDir });
    // Only now has the apply transaction committed — reflect that truthfully.
    job.liveDataChanged = true;
    step(job, 'apply', 'Backup applied; live data replaced');

    // ── Phase 6: finalize — regenerate secret, invalidate sessions, record ──
    // Re-seed the session-signing secret first: the backup carried none and the
    // apply wiped `app_config`, so without this the table has no secret. Then
    // invalidate existing sessions so pre-restore cookies no longer authenticate.
    step(job, 'finalize', 'Regenerating the session-signing secret');
    await regenerateSessionSecret();
    step(job, 'finalize', 'Invalidating existing administrator sessions');
    await invalidateSessions();
    recordEvent(db, { type: 'restore-completed', description: 'Restore completed' });
    step(job, 'finalize', 'Restore completed');

    // ── Phase 7: regenerate preview caches (best-effort, non-fatal) ─────────
    // The apply wiped `widget_previews` / `dashboard_previews`; refill them so
    // the lists show thumbnails right away. The restore has ALREADY succeeded,
    // so any failure here is logged on the step and swallowed — it never flips
    // the job to `failed` (Req 10.7). Skipped when no regenerator is wired.
    if (regeneratePreviews) {
      step(job, 'regenerate', 'Regenerating widget and dashboard previews');
      try {
        await regeneratePreviews();
        step(job, 'regenerate', 'Preview regeneration complete');
      } catch (err) {
        step(
          job,
          'regenerate',
          `Preview regeneration encountered an error (restore already succeeded): ${summarizeError(err)}`,
        );
      }
    }

    job.status = 'completed';
  } catch (err: unknown) {
    // Terminal failure in the current phase. The step log + failing phase are
    // retained; `liveDataChanged` reflects whether the apply committed, and the
    // safety-snapshot path (if the snapshot ran) is already on the record.
    job.status = 'failed';
    job.error = summarizeError(err);
    step(job, job.phase, `Restore failed during ${job.phase} phase`);
    // Record the failure with NO secret values (Req 13.2). The failing phase is
    // safe to include; the summary comes from error messages written to be
    // secret-free.
    recordEvent(db, {
      type: 'restore-failed',
      description: `Restore failed during ${job.phase} phase`,
    });
  } finally {
    // ALWAYS lift the gate and resume the scheduler so a failed restore can
    // never freeze the installation (Req 12.1). `end()` is safe even if the
    // gate was never begun (e.g. a pre-quiesce failure).
    restoreGate.end();
    restoreRunning = false;
    try {
      await resumeScheduler();
    } catch {
      // Resuming the scheduler must never mask the job outcome; the gate is
      // already lifted (tick() will run again regardless).
    }
  }
}

/**
 * Starts a restore and returns its `jobId` immediately. The phases run
 * asynchronously in the background, updating the in-memory {@link RestoreJobRecord}
 * (poll it via {@link getRestoreJob}).
 *
 * @param deps  injected dependencies (handles, gate, dirs, hooks)
 * @param input the uploaded archive bytes + the lenient-assets flag
 * @returns the new job's id
 * @throws {RestoreAlreadyRunningError} when another restore job is still running
 */
export function startRestore(deps: RestoreDeps, input: RestoreInput): string {
  if (restoreRunning) {
    throw new RestoreAlreadyRunningError();
  }
  restoreRunning = true;
  const id = randomUUID();
  const job: RestoreJobRecord = {
    id,
    phase: 'validate',
    status: 'running',
    steps: [],
    liveDataChanged: false,
  };
  JOBS.set(id, job);

  // Run the pipeline in the background; startRestore returns the id right away.
  // runRestore handles all of its own errors (the catch sets `failed`), so this
  // dangling promise cannot reject.
  void runRestore(job, deps, input);

  return id;
}
