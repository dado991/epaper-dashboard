/**
 * Admin API routes for the Backup & Restore feature.
 *
 * Two registration entry points:
 *
 * - {@link registerBackupRoutes} — `GET /api/backup`: assembles a
 *   Backup_Archive from the current database and widget images via
 *   {@link exportBackup}, responds with the ZIP as a downloadable attachment
 *   under a timestamped filename (`application/zip` + `Content-Disposition`),
 *   and records a `backup-created` trace event on success (Req 4.1–4.3). It sits
 *   behind the admin listener's auth hook (registered in `app.ts` after
 *   `createAuthHook`), so it requires an authenticated administrator on a
 *   running installation (Req 4.4) — it is deliberately NOT listed in
 *   `PUBLIC_ADMIN_ROUTES`.
 *
 * - {@link registerRestoreRoutes} — `POST /api/restore` and
 *   `GET /api/restore/:jobId`. These must work during first-run setup (before a
 *   session exists), so they are registered **ahead of** the admin auth hook
 *   with their own "setup-incomplete OR authenticated" guard (Req 14.7),
 *   mirroring how `registerSettingsRoutes` is registered. The restore upload
 *   raises the per-request multipart file-size limit above the global 5 MB cap
 *   (backups include images).
 *
 * While a restore is in progress the Restore_Gate is active: a backup download
 * is rejected with 503 (Req 15.2) and a *second* concurrent `POST /api/restore`
 * is rejected with 503 (Req 15.1). The gate is injected as an optional
 * dependency so `index.ts` can wire the real `RestoreGate` instance without this
 * module depending on it directly; when absent, the routes behave as if the
 * gate is inactive.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { DbClient } from '../../db/client.js';
import { recordEvent } from '../events/recorder.js';
import { isSetupComplete } from '../settings/service.js';
import { exportBackup, readAppVersion } from './exportService.js';
import {
  getRestoreJob,
  RestoreAlreadyRunningError,
  startRestore,
  type RestoreDeps,
} from './restoreJob.js';
import { readSchemaMarker } from './schemaMarker.js';
import { DEFAULT_SECRET_MODE, isSecretMode, type SecretMode } from './secrets.js';

/**
 * Minimal shape of the Restore_Gate this module depends on. Keeping it as a
 * structural type (rather than importing the real class, which does not exist
 * yet) keeps the backup routes loosely coupled; Task 5/11 injects the real
 * instance.
 */
export interface RestoreGateLike {
  /** True while a restore is in progress and admin operations must be rejected. */
  readonly isActive: boolean;
}

/** Options for {@link registerBackupRoutes}. */
export interface BackupRoutesOptions {
  /** Directory on disk holding widget-image files (`<widgetId>.<ext>`). */
  widgetImageDir: string;
  /**
   * Optional Restore_Gate. When present and active, the backup download is
   * rejected with 503 (Req 15.2). Absent in current tests / before Task 5.
   */
  restoreGate?: RestoreGateLike;
}

/**
 * Builds the `Content-Disposition` filename for a backup download. The filename
 * embeds a filesystem-safe UTC timestamp so repeated downloads are
 * distinguishable (Req 4.2), e.g. `backup-2025-01-02T03-04-05Z.zip`.
 */
function backupFileName(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[:.]/g, '-');
  return `backup-${stamp}.zip`;
}

/**
 * Registers the backup download route on the admin listener. The route is
 * protected by the admin auth hook (it is not in `PUBLIC_ADMIN_ROUTES`), so it
 * requires an authenticated administrator (Req 4.4).
 */
export function registerBackupRoutes(
  app: FastifyInstance,
  db: DbClient,
  options: BackupRoutesOptions,
): void {
  const { widgetImageDir, restoreGate } = options;

  // GET /api/backup — download a Backup_Archive as a timestamped attachment.
  // Query params:
  //   - `secretMode` ('strip' | 'encrypt' | 'include'); defaults to 'strip'.
  //   - `passphrase` (required when secretMode === 'encrypt').
  app.get<{ Querystring: { secretMode?: string; passphrase?: string } }>(
    '/api/backup',
    async (request, reply) => {
      // Reject while a restore is in progress (Req 15.2).
      if (restoreGate?.isActive) {
        return reply.status(503).send({ error: 'A restore is in progress' });
      }

      // Resolve the secret-handling mode (default strip).
      const rawMode = request.query.secretMode;
      if (rawMode !== undefined && !isSecretMode(rawMode)) {
        return reply.status(400).send({
          error: `Invalid secretMode "${rawMode}" (expected strip | encrypt | include)`,
        });
      }
      const secretMode: SecretMode = rawMode ?? DEFAULT_SECRET_MODE;

      const passphrase = request.query.passphrase;
      if (secretMode === 'encrypt' && (!passphrase || passphrase.length === 0)) {
        return reply
          .status(400)
          .send({ error: 'An encrypted backup requires a non-empty passphrase' });
      }

      const [appVersion, schemaMarker] = await Promise.all([readAppVersion(), readSchemaMarker()]);

      const { archive } = await exportBackup(db, {
        widgetImageDir,
        appVersion,
        schemaMarker,
        secretMode,
        passphrase,
      });

      // Record a `backup-created` trace event only after a successful export
      // (Req 4.3). Fire-and-forget: never blocks or breaks the response. The
      // description notes the secret mode but never the passphrase.
      recordEvent(db, {
        type: 'backup-created',
        description: `Backup archive created for download (secretMode: ${secretMode})`,
      });

      const fileName = backupFileName(new Date());
      return reply
        .status(200)
        .header('Content-Type', 'application/zip')
        .header('Content-Disposition', `attachment; filename="${fileName}"`)
        .send(archive);
    },
  );
}

/**
 * Per-request multipart file-size limit for the restore upload (bytes).
 *
 * The admin listener registers `@fastify/multipart` with a global 5 MB limit
 * for widget-image uploads; a Backup_Archive bundles the widget images and so
 * can comfortably exceed that. The restore route therefore raises the limit for
 * its own request only (via `request.file({ limits: { fileSize } })`), leaving
 * the global widget-upload limit unchanged (design "Multipart limit").
 */
export const RESTORE_UPLOAD_FILE_SIZE_LIMIT = 512 * 1024 * 1024;

/**
 * The subset of {@link RestoreDeps} the restore routes need to supply
 * themselves. `db` and `restoreGate` are known at route-registration time (they
 * are the same shared instances the rest of the admin listener uses). The
 * remaining pieces — the raw better-sqlite3 handle, directories, version
 * markers, and the session/scheduler hooks — are only fully assembled during
 * end-to-end wiring (Task 11, `index.ts`), so they are obtained lazily per
 * restore via {@link RestoreRoutesOptions.getRestoreDeps}.
 */
export interface RestoreRoutesOptions {
  /**
   * Optional Restore_Gate. When present and active, starting a *second*
   * concurrent restore is rejected with 503 (Req 15.1). Absent in tests that
   * do not exercise the gate.
   */
  restoreGate?: RestoreGateLike;
  /**
   * Factory returning the full {@link RestoreDeps} used to drive a restore. A
   * factory (rather than a plain object) lets `index.ts` capture the shared
   * sqlite handle, gate, dirs, and hooks once and hand them over only when a
   * restore actually starts, keeping this module free of those concrete
   * dependencies.
   */
  getRestoreDeps: () => RestoreDeps;
  /**
   * When true, the restore routes skip the session-authentication half of their
   * guard — mirroring the admin auth hook's `disableAuth` escape hatch so the
   * dev/debug `DISABLE_AUTH` mode behaves consistently across every admin
   * route. Setup-incompleteness still short-circuits the guard as usual; this
   * only relaxes the "must be authenticated" check on a running installation.
   * NEVER enable in production.
   */
  disableAuth?: boolean;
}

/** Parses the `lenientAssets` multipart field value into a boolean. */
function parseLenientAssets(value: unknown): boolean {
  if (typeof value === 'string') {
    return value === 'true' || value === '1';
  }
  if (typeof value === 'boolean') {
    return value;
  }
  return false;
}

/**
 * Registers the restore endpoints on the admin listener. Unlike the backup
 * download, these must work during first-run setup (before any session
 * exists), so they are registered **ahead of** the admin auth hook (mirroring
 * `registerSettingsRoutes`) and carry their own guard: a request is allowed
 * when setup is not yet complete OR the request is authenticated. On a running
 * (setup-complete) installation an unauthenticated request is rejected with 401
 * (Req 14.7).
 *
 * - `POST /api/restore` — multipart (archive file + `lenientAssets` flag);
 *   quick-rejects obviously-invalid input (no file / empty) with 400; returns
 *   503 while a restore is already in progress (Req 15.1); otherwise starts a
 *   Restore_Job and returns `{ jobId }` with 202 (Req 13.1).
 * - `GET /api/restore/:jobId` — returns the Restore_Job record, or 404 when the
 *   id is unknown (Req 13.2). It is intentionally *not* gated on the
 *   Restore_Gate so the progress page can keep polling while a restore runs.
 */
export function registerRestoreRoutes(
  app: FastifyInstance,
  db: DbClient,
  options: RestoreRoutesOptions,
): void {
  const { restoreGate, getRestoreDeps, disableAuth } = options;

  /**
   * Shared guard: allow the request only when auth is disabled (dev/debug), OR
   * first-run setup has not been completed yet, OR the request carries an
   * authenticated session. Returns `true` when the request may proceed;
   * otherwise it has already sent a 401 and the caller must return (Req 14.7).
   */
  async function allowSetupOrAuthenticated(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<boolean> {
    // Dev/debug escape hatch — consistent with the admin auth hook's
    // `disableAuth`. NEVER enabled in production.
    if (disableAuth) {
      return true;
    }
    const setupComplete = await isSetupComplete(db);
    if (!setupComplete) {
      return true;
    }
    if (request.session.get('authenticated') === true) {
      return true;
    }
    await reply.code(401).send({ error: 'Unauthorized' });
    return false;
  }

  // POST /api/restore — upload a Backup_Archive and start a restore job.
  app.post('/api/restore', async (request, reply) => {
    if (!(await allowSetupOrAuthenticated(request, reply))) {
      return reply;
    }

    // Reject a second concurrent restore while one is already applying (Req 15.1).
    if (restoreGate?.isActive) {
      return reply.status(503).send({ error: 'A restore is already in progress' });
    }

    // Read the uploaded archive with a per-request file-size limit well above
    // the global 5 MB widget-upload cap (backups include images). Reading the
    // part into a Buffer surfaces an oversized upload as a thrown limit error.
    const part = await request.file({
      limits: { fileSize: RESTORE_UPLOAD_FILE_SIZE_LIMIT },
    });

    if (!part) {
      return reply.status(400).send({ error: 'No backup archive uploaded' });
    }

    let zip: Buffer;
    try {
      zip = await part.toBuffer();
    } catch (err) {
      // `@fastify/multipart` throws when the per-request fileSize limit is
      // exceeded; treat an oversized or unreadable upload as invalid input.
      const message = err instanceof Error ? err.message : 'Could not read uploaded archive';
      return reply.status(400).send({ error: message });
    }

    // Quick-reject obviously-invalid input before doing any work (Req 13.1).
    if (zip.length === 0) {
      return reply.status(400).send({ error: 'Uploaded backup archive is empty' });
    }

    // The `lenientAssets` flag rides alongside the file as a multipart field.
    // `@fastify/multipart` (attachFieldsToBody off) exposes sibling fields on
    // the file part's `fields` map; fall back to `false` when absent.
    const lenientField = (part.fields as Record<string, unknown> | undefined)?.lenientAssets;
    const lenientValue =
      lenientField && typeof lenientField === 'object' && 'value' in lenientField
        ? (lenientField as { value: unknown }).value
        : lenientField;
    const lenientAssets = parseLenientAssets(lenientValue);

    // `confirmPartial` (same multipart-field shape) signals the operator has
    // reviewed an older backup's skipped-rows report and chose to proceed with a
    // partial restore. Absent/false => a backup that would skip rows pauses at
    // `needs-confirmation` instead of mutating anything (Req: partial-restore
    // confirmation for older-format backups).
    const confirmField = (part.fields as Record<string, unknown> | undefined)?.confirmPartial;
    const confirmValue =
      confirmField && typeof confirmField === 'object' && 'value' in confirmField
        ? (confirmField as { value: unknown }).value
        : confirmField;
    const confirmPartial = parseLenientAssets(confirmValue);

    // `passphrase` (same multipart-field shape) is required to decrypt an
    // `encrypt`-mode backup; absent/empty for strip/include archives. It is
    // forwarded to the restore engine and never logged or recorded.
    const passphraseField = (part.fields as Record<string, unknown> | undefined)?.passphrase;
    const passphraseValue =
      passphraseField && typeof passphraseField === 'object' && 'value' in passphraseField
        ? (passphraseField as { value: unknown }).value
        : passphraseField;
    const passphrase = typeof passphraseValue === 'string' ? passphraseValue : undefined;

    let jobId: string;
    try {
      jobId = startRestore(getRestoreDeps(), {
        zip,
        lenientAssets,
        confirmPartial,
        passphrase,
      });
    } catch (err) {
      // Both uploads passed the gate check above before either job reached the
      // quiesce step; the second one is refused here.
      if (err instanceof RestoreAlreadyRunningError) {
        return reply.status(503).send({ error: 'A restore is already in progress' });
      }
      throw err;
    }
    return reply.status(202).send({ jobId });
  });

  // GET /api/restore/:jobId — poll a restore job's progress/outcome. Not gated
  // on the Restore_Gate so the progress page can keep polling during a restore.
  app.get<{ Params: { jobId: string } }>('/api/restore/:jobId', async (request, reply) => {
    if (!(await allowSetupOrAuthenticated(request, reply))) {
      return reply;
    }

    const job = getRestoreJob(request.params.jobId);
    if (!job) {
      return reply.status(404).send({ error: 'Restore job not found' });
    }
    return reply.status(200).send(job);
  });
}
