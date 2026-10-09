import { createHash } from 'node:crypto';
import { strFromU8, unzipSync } from 'fflate';
import {
  CURRENT_BACKUP_FORMAT_VERSION,
  DATA_FILE_PATHS,
  MANIFEST_PATH,
  PAYLOAD_PATH,
  entityKindsForVersion,
  type BackupManifest,
  type EntityKind,
  type LogicalData,
} from './format.js';
import { DecryptionError, decryptPayload, isEncryptionParams } from './crypto.js';

/**
 * Pure validation of a Backup_Archive.
 *
 * {@link validateArchive} is a side-effect-free function from a ZIP buffer
 * (plus a {@link ValidationOptions.lenientAssets} flag) to a structured
 * {@link ValidationResult}. It never reads or writes live data, the filesystem,
 * or the database (Req 5.1, 5.7) — the restore engine runs it *before* touching
 * anything, so a failing validation changes nothing.
 *
 * Checks run in order; the first *structural* failure short-circuits (there is
 * no point verifying checksums of files that are not there, or referential
 * integrity of data that could not be parsed):
 *
 *   1. ZIP opens; `manifest.json` present and JSON-parseable (Req 5.2).
 *   2. `backupFormatVersion` understood + a transform path exists (Req 5.3, 7.4).
 *   3. Every required `data/*.json` declared present (Req 5.4).
 *   4. Every file/asset checksum matches the manifest (Req 5.5).
 *   5. Referential integrity across the parsed LogicalData (Req 5.6).
 *   6. Asset presence — a missing referenced asset is an *error* in strict mode
 *      and a *warning* in lenient mode (Req 6.2, 6.3).
 *
 * Checks 1–5 are errors regardless of {@link ValidationOptions.lenientAssets}
 * (Req 6.4); only the asset-presence check (6) is downgraded under lenient mode.
 */

/** Options controlling validation. */
export interface ValidationOptions {
  /**
   * When true, a Backup_Asset referenced by a widget but absent from the
   * archive is recorded as a warning rather than an error (Req 6.1–6.3).
   */
  lenientAssets: boolean;
  /**
   * Passphrase for an `encrypt`-mode backup. Ignored for strip/include
   * archives. When the manifest declares encryption and this is absent/wrong,
   * validation fails with a (secret-free) decryption error.
   */
  passphrase?: string;
}

/** The structured outcome of validating a Backup_Archive. */
export interface ValidationResult {
  /** Overall pass/fail. True only when {@link errors} is empty. */
  ok: boolean;
  /** Fatal problems that fail validation. */
  errors: string[];
  /** Non-fatal problems (e.g. a missing asset under lenient mode). */
  warnings: string[];
  /** The parsed manifest, present once the archive is structurally valid. */
  manifest?: BackupManifest;
  /** The parsed logical data, present once every data file parses. */
  data?: LogicalData;
}

/** Computes the lowercase hex SHA-256 of a byte buffer. */
function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Narrowing guard for the manifest shape we rely on. We validate only the
 * fields the checks below read; a structurally-wrong manifest is treated the
 * same as an unparseable one (Req 5.2).
 */
function isBackupManifest(value: unknown): value is BackupManifest {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as Record<string, unknown>;
  if (typeof m.backupFormatVersion !== 'number') return false;
  if (typeof m.files !== 'object' || m.files === null) return false;
  if (!Array.isArray(m.assets)) return false;
  return true;
}

/**
 * Determines whether the given format version can be brought to the current
 * version. transform.ts (Task 4) owns the real transform registry; until it
 * exists, "understood" is a self-contained version-range check: a version is
 * understood iff `1 <= version <= CURRENT_BACKUP_FORMAT_VERSION`. A version
 * above current (produced by a newer app) or below 1 has no transform path
 * (Req 5.3, 7.4).
 */
function hasTransformPath(fromVersion: number): boolean {
  return (
    Number.isInteger(fromVersion) &&
    fromVersion >= 1 &&
    fromVersion <= CURRENT_BACKUP_FORMAT_VERSION
  );
}

/** Builds a failing result, preserving any warnings/manifest/data gathered so far. */
function fail(
  errors: string[],
  warnings: string[],
  extra?: Pick<ValidationResult, 'manifest' | 'data'>,
): ValidationResult {
  return { ok: false, errors, warnings, ...extra };
}

/**
 * Validates a Backup_Archive and returns a structured {@link ValidationResult}.
 * Pure: no live-data access, no filesystem writes (Req 5.1, 5.7).
 */
export function validateArchive(zip: Buffer, opts: ValidationOptions): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // ── Check 1: ZIP opens; manifest present + JSON-parseable (Req 5.2) ──────
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(zip));
  } catch {
    errors.push('Backup archive could not be opened as a valid ZIP.');
    return fail(errors, warnings);
  }

  const manifestBytes = entries[MANIFEST_PATH];
  if (!manifestBytes) {
    errors.push(`Backup manifest (${MANIFEST_PATH}) is missing from the archive.`);
    return fail(errors, warnings);
  }

  let manifest: BackupManifest;
  try {
    const parsed: unknown = JSON.parse(strFromU8(manifestBytes));
    if (!isBackupManifest(parsed)) {
      errors.push('Backup manifest is malformed.');
      return fail(errors, warnings);
    }
    manifest = parsed;
  } catch {
    errors.push('Backup manifest is not valid JSON.');
    return fail(errors, warnings);
  }

  // ── Check 2: format version understood + transform path exists (5.3, 7.4) ─
  if (!hasTransformPath(manifest.backupFormatVersion)) {
    errors.push(
      `Unsupported backup format version ${manifest.backupFormatVersion}; ` +
        `this installation understands versions 1 through ${CURRENT_BACKUP_FORMAT_VERSION}.`,
    );
    return fail(errors, warnings, { manifest });
  }

  // ── Check 2b: decrypt an encrypted backup into its inner payload entries ──
  // An `encrypt`-mode archive carries the manifest in clear text (so the format
  // version + KDF params are readable) plus a single encrypted PAYLOAD_PATH
  // blob. We decrypt it with the supplied passphrase and replace `entries` with
  // the inner ZIP's contents, so every subsequent check (required files,
  // checksums, referential integrity) runs unchanged on the plaintext payload.
  if (manifest.secretMode === 'encrypt' || manifest.encryption) {
    if (!isEncryptionParams(manifest.encryption)) {
      errors.push('Backup is marked encrypted but its encryption parameters are malformed.');
      return fail(errors, warnings, { manifest });
    }
    const blob = entries[PAYLOAD_PATH];
    if (!blob) {
      errors.push(`Encrypted backup is missing its payload (${PAYLOAD_PATH}).`);
      return fail(errors, warnings, { manifest });
    }
    let innerZip: Uint8Array;
    try {
      innerZip = decryptPayload(blob, manifest.encryption, opts.passphrase ?? '');
    } catch (err) {
      errors.push(err instanceof DecryptionError ? err.message : 'Could not decrypt the backup.');
      return fail(errors, warnings, { manifest });
    }
    try {
      entries = unzipSync(innerZip);
    } catch {
      errors.push('Decrypted backup payload is not a valid archive (wrong passphrase?).');
      return fail(errors, warnings, { manifest });
    }
  }

  // ── Check 3: every required data/*.json declared + present (Req 5.4) ──────
  // The required set is version-dependent: a v1 archive legitimately has no
  // `data/layouts.json` (the Flexible Layouts entity did not exist yet).
  const expectedKinds = entityKindsForVersion(manifest.backupFormatVersion);
  let missingFile = false;
  for (const kind of expectedKinds) {
    const archivePath = DATA_FILE_PATHS[kind as EntityKind];
    if (!(archivePath in manifest.files)) {
      errors.push(`Manifest does not declare required data file "${archivePath}".`);
      missingFile = true;
      continue;
    }
    if (!entries[archivePath]) {
      errors.push(`Required data file "${archivePath}" is missing from the archive.`);
      missingFile = true;
    }
  }
  if (missingFile) {
    return fail(errors, warnings, { manifest });
  }

  // ── Check 4: every file/asset checksum matches the manifest (Req 5.5) ─────
  let checksumMismatch = false;
  for (const [archivePath, { sha256: expected }] of Object.entries(manifest.files)) {
    const bytes = entries[archivePath];
    if (!bytes) {
      // A declared file not present in the archive is a missing-file error.
      errors.push(`Declared file "${archivePath}" is missing from the archive.`);
      checksumMismatch = true;
      continue;
    }
    const actual = sha256(bytes);
    if (actual !== expected) {
      errors.push(`Checksum mismatch for "${archivePath}".`);
      checksumMismatch = true;
    }
  }

  // Present assets must match their recorded checksum. (Assets flagged
  // present:false in the manifest are the subject of the asset-presence check.)
  for (const asset of manifest.assets) {
    if (!asset.present) continue;
    const bytes = entries[asset.path];
    if (!bytes) {
      // Manifest claims the asset is present, but it is absent from the archive.
      errors.push(`Asset "${asset.path}" declared present but missing from the archive.`);
      checksumMismatch = true;
      continue;
    }
    if (asset.sha256 === null || sha256(bytes) !== asset.sha256) {
      errors.push(`Checksum mismatch for asset "${asset.path}".`);
      checksumMismatch = true;
    }
  }
  if (checksumMismatch) {
    return fail(errors, warnings, { manifest });
  }

  // ── Parse the logical data (every data file is present + checksum-verified) ─
  let data: LogicalData;
  try {
    data = {
      settings: parseRows(entries, DATA_FILE_PATHS.settings),
      appConfig: parseRows(entries, DATA_FILE_PATHS.appConfig),
      // `layouts` is absent in a v1 archive; default to [] so the shape is
      // uniform. The transform chain synthesizes the built-ins on upgrade.
      layouts: entries[DATA_FILE_PATHS.layouts]
        ? parseRows(entries, DATA_FILE_PATHS.layouts)
        : [],
      dashboards: parseRows(entries, DATA_FILE_PATHS.dashboards),
      widgets: parseRows(entries, DATA_FILE_PATHS.widgets),
      devices: parseRows(entries, DATA_FILE_PATHS.devices),
      devicePages: parseRows(entries, DATA_FILE_PATHS.devicePages),
      dashboardWidgets: parseRows(entries, DATA_FILE_PATHS.dashboardWidgets),
      schedules: parseRows(entries, DATA_FILE_PATHS.schedules),
      events: parseRows(entries, DATA_FILE_PATHS.events),
    };
  } catch {
    errors.push('A data file could not be parsed as a JSON array of rows.');
    return fail(errors, warnings, { manifest });
  }

  // ── Check 5: referential integrity across the parsed LogicalData (Req 5.6) ─
  const refErrors = checkReferentialIntegrity(data, manifest.backupFormatVersion);
  if (refErrors.length > 0) {
    errors.push(...refErrors);
    return fail(errors, warnings, { manifest, data });
  }

  // ── Check 6: asset presence (error strict / warning lenient) (6.2, 6.3) ───
  // Every asset a widget references must be present in the archive. The export
  // service records one manifest asset entry per widget-referenced image; a
  // `present:false` entry (or one whose bytes are absent) is a missing asset.
  for (const asset of manifest.assets) {
    const presentInArchive = asset.present && Boolean(entries[asset.path]);
    if (presentInArchive) continue;
    const message = `Widget ${asset.widgetId} references asset "${asset.path}" which is missing from the backup.`;
    if (opts.lenientAssets) {
      warnings.push(message);
    } else {
      errors.push(message);
    }
  }

  return { ok: errors.length === 0, errors, warnings, manifest, data };
}

/**
 * Parses a `data/*.json` archive entry into an array of rows. Throws when the
 * entry is absent or does not decode to a JSON array (the caller converts the
 * throw into a validation error).
 */
function parseRows<T>(entries: Record<string, Uint8Array>, archivePath: string): T[] {
  const bytes = entries[archivePath];
  if (!bytes) {
    throw new Error(`missing data file ${archivePath}`);
  }
  const parsed: unknown = JSON.parse(strFromU8(bytes));
  if (!Array.isArray(parsed)) {
    throw new Error(`data file ${archivePath} is not a JSON array`);
  }
  return parsed as T[];
}

/**
 * Verifies every foreign-key reference in the logical data resolves to an
 * entity present in the backup (Req 5.6). The FK graph (see schema.ts):
 *
 *   dashboards        -> layouts (layoutId)   [v2+ archives only]
 *   device_pages      -> devices (deviceId), dashboards (defaultDashboardId)
 *   dashboard_widgets -> dashboards (dashboardId), widgets (widgetId)
 *   schedules         -> device_pages (pageId), dashboards (dashboardId)
 *
 * `events` carries only nullable, non-FK entity references (the audit trail is
 * meant to outlive the entities it references), so it is restored as-is and not
 * checked here.
 */
function checkReferentialIntegrity(data: LogicalData, version: number): string[] {
  const errors: string[] = [];

  const deviceIds = new Set(data.devices.map((d) => d.id));
  const dashboardIds = new Set(data.dashboards.map((d) => d.id));
  const widgetIds = new Set(data.widgets.map((w) => w.id));
  const devicePageIds = new Set(data.devicePages.map((p) => p.id));

  // dashboards -> layouts (layoutId) only exists in a current-shape (v2+)
  // archive. In a v1 archive dashboards still carry `layoutTemplate`; the
  // layout reference is created by the v1 -> v2 transform, which validates its
  // own mapping (unmappable dashboards are skipped, not silently broken).
  if (version >= 2) {
    const layoutIds = new Set(data.layouts.map((l) => l.id));
    for (const dashboard of data.dashboards) {
      if (dashboard.layoutId === null) {
        errors.push(`dashboard ${dashboard.id} has no layout assigned.`);
      } else if (!layoutIds.has(dashboard.layoutId)) {
        errors.push(
          `dashboard ${dashboard.id} references missing layout ${dashboard.layoutId}.`,
        );
      }
    }
  }

  for (const page of data.devicePages) {
    if (!deviceIds.has(page.deviceId)) {
      errors.push(`device_page ${page.id} references missing device ${page.deviceId}.`);
    }
    if (!dashboardIds.has(page.defaultDashboardId)) {
      errors.push(
        `device_page ${page.id} references missing dashboard ${page.defaultDashboardId}.`,
      );
    }
  }

  for (const dw of data.dashboardWidgets) {
    if (!dashboardIds.has(dw.dashboardId)) {
      errors.push(
        `dashboard_widget (dashboard ${dw.dashboardId}, slot ${dw.slotIndex}) references missing dashboard ${dw.dashboardId}.`,
      );
    }
    if (!widgetIds.has(dw.widgetId)) {
      errors.push(
        `dashboard_widget (dashboard ${dw.dashboardId}, slot ${dw.slotIndex}) references missing widget ${dw.widgetId}.`,
      );
    }
  }

  for (const schedule of data.schedules) {
    if (!devicePageIds.has(schedule.pageId)) {
      errors.push(`schedule ${schedule.id} references missing device_page ${schedule.pageId}.`);
    }
    if (!dashboardIds.has(schedule.dashboardId)) {
      errors.push(`schedule ${schedule.id} references missing dashboard ${schedule.dashboardId}.`);
    }
  }

  return errors;
}
