import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { strToU8, zipSync, type Zippable } from 'fflate';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  CURRENT_BACKUP_FORMAT_VERSION,
  DATA_FILE_PATHS,
  ENTITY_INSERT_ORDER,
  MANIFEST_PATH,
  PAYLOAD_PATH,
  WIDGET_IMAGES_ASSET_DIR,
  type BackupManifest,
  type EntityKind,
  type LogicalData,
} from './format.js';
import { encryptPayload } from './crypto.js';
import {
  DEFAULT_SECRET_MODE,
  stripWidgetSecrets,
  type SecretMode,
  type StrippedSecretField,
} from './secrets.js';

/**
 * `app_config` keys that are machine-local secrets and must never be backed up.
 * The session-signing secret is regenerated on the next startup after a
 * restore, so exporting it would only leak a session-forgery key.
 */
const EXCLUDED_APP_CONFIG_KEYS = new Set<string>(['session_secret']);

/**
 * The result of {@link exportBackup}: the assembled ZIP buffer plus the
 * manifest and any non-fatal warnings (e.g. referenced widget images missing
 * on disk). Mirrors the design's `ExportResult` shape.
 */
export interface ExportResult {
  /** The assembled Backup_Archive as a Node Buffer. */
  archive: Buffer;
  /** Non-fatal warnings surfaced during export (missing assets, etc.). */
  warnings: string[];
  /** The manifest written at the archive root. */
  manifest: BackupManifest;
}

/** Options controlling an export. */
export interface ExportOptions {
  /** Directory on disk holding widget-image files (`<widgetId>.<ext>`). */
  widgetImageDir: string;
  /** Backend `package.json` version, recorded in the manifest. */
  appVersion: string;
  /** Latest-applied Drizzle migration tag (see {@link readSchemaMarker}). */
  schemaMarker: string;
  /**
   * How to treat secret `widgets.config` fields. Defaults to
   * {@link DEFAULT_SECRET_MODE} (`'strip'`). See {@link SecretMode}.
   */
  secretMode?: SecretMode;
  /**
   * Required when `secretMode === 'encrypt'`: the passphrase used to derive the
   * payload encryption key. Ignored for the other modes.
   */
  passphrase?: string;
}

/** A widget-image asset discovered on (or missing from) disk. */
interface AssetEntry {
  /** Archive path, e.g. `assets/widget-images/1.png`. */
  path: string;
  widgetId: number;
  /** File bytes, or `null` when the file was absent on disk. */
  bytes: Uint8Array | null;
}

/**
 * Reads the backend `package.json` version so a caller can populate
 * {@link ExportOptions.appVersion} without duplicating the path logic.
 *
 * At runtime this module is at `dist/modules/backup/exportService.js` and the
 * backend `package.json` is three levels up; under tsx/vitest the same relative
 * path resolves from `src/modules/backup/`.
 */
export async function readAppVersion(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pkgPath = path.resolve(here, '..', '..', '..', 'package.json');
  const raw = await readFile(pkgPath, 'utf8');
  const pkg = JSON.parse(raw) as { version?: string };
  return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
}

/** Computes the lowercase hex SHA-256 of a byte buffer. */
function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Reads every in-scope table into the logical layout. `render_cache`,
 * `widget_previews`, `dashboard_previews`, and the Immich cache are
 * intentionally excluded (all regenerable caches, never read here).
 *
 * Two always-on secret exclusions, independent of the chosen {@link SecretMode}
 * (decided with the project owner):
 *   - `settings.adminPasswordHash` is blanked — a restore recreates admin
 *     credentials via first-run setup, so the hash never travels in a backup.
 *   - the session-signing `app_config` secret row is dropped — it is a
 *     machine-local key regenerated on the next startup after a restore.
 *
 * `devices.deviceTokenHash` is deliberately kept: it is only an opaque device
 * identifier/credential hash and restored devices must keep working.
 */
function readLogicalData(db: DbClient): LogicalData {
  const settings = db
    .select()
    .from(schema.settings)
    .all()
    // Never back up the admin password hash (recreated via setup on restore).
    .map((row) => ({ ...row, adminPasswordHash: '' }));

  const appConfig = db
    .select()
    .from(schema.appConfig)
    .all()
    // Drop machine-local secrets (session signing key) — regenerated on restore.
    .filter((row) => !EXCLUDED_APP_CONFIG_KEYS.has(row.key));

  return {
    settings,
    appConfig,
    layouts: db.select().from(schema.layouts).all(),
    // Explicit projection: dashboards.revision is local render-cache bookkeeping
    // and must never enter an archive.
    dashboards: db
      .select({
        id: schema.dashboards.id,
        name: schema.dashboards.name,
        orientation: schema.dashboards.orientation,
        boxBorderStyle: schema.dashboards.boxBorderStyle,
        boxBorderWidth: schema.dashboards.boxBorderWidth,
        boxBorderColor: schema.dashboards.boxBorderColor,
        boxBackground: schema.dashboards.boxBackground,
        refreshIntervalSeconds: schema.dashboards.refreshIntervalSeconds,
        layoutId: schema.dashboards.layoutId,
      })
      .from(schema.dashboards)
      .all(),
    widgets: db.select().from(schema.widgets).all(),
    devices: db.select().from(schema.devices).all(),
    devicePages: db.select().from(schema.devicePages).all(),
    dashboardWidgets: db.select().from(schema.dashboardWidgets).all(),
    schedules: db.select().from(schema.schedules).all(),
    events: db.select().from(schema.events).all(),
  };
}

/**
 * Derives the on-disk image file name a widget references, if any.
 *
 * Widgets store their image path in `config.src` as a filesystem path ending in
 * `<widgetId>.<ext>` (see widgets/imageStore.ts). We only treat a `src` that
 * resolves into `widgetImageDir` as a backup-managed asset; external URLs and
 * provider-sourced images (e.g. Immich cache) are not part of the archive.
 *
 * @returns the file's base name (e.g. `1.png`) or `null` when the widget has no
 *          backup-managed image.
 */
function widgetImageFileName(configJson: string, widgetImageDir: string): string | null {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(configJson) as Record<string, unknown>;
  } catch {
    return null;
  }
  const src = config.src;
  if (typeof src !== 'string' || src.length === 0) {
    return null;
  }
  const resolvedDir = path.resolve(widgetImageDir);
  const resolvedSrc = path.resolve(src);
  // Only assets that live inside the managed widget-image directory are backed up.
  if (path.dirname(resolvedSrc) !== resolvedDir) {
    return null;
  }
  return path.basename(resolvedSrc);
}

/**
 * Enumerates widget-image assets referenced by the given widgets, reading each
 * file from `widgetImageDir`. A referenced-but-absent file yields an entry with
 * `bytes: null` (recorded as `present:false` later) so the archive can still be
 * produced (Req 3).
 */
async function enumerateAssets(
  widgets: LogicalData['widgets'],
  widgetImageDir: string,
): Promise<AssetEntry[]> {
  const entries: AssetEntry[] = [];
  for (const widget of widgets) {
    const fileName = widgetImageFileName(widget.config, widgetImageDir);
    if (!fileName) continue;
    const archivePath = `${WIDGET_IMAGES_ASSET_DIR}/${fileName}`;
    try {
      const buf = await readFile(path.join(widgetImageDir, fileName));
      entries.push({ path: archivePath, widgetId: widget.id, bytes: new Uint8Array(buf) });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        entries.push({ path: archivePath, widgetId: widget.id, bytes: null });
      } else {
        throw err;
      }
    }
  }
  return entries;
}

/** The assembled logical-payload entries plus the manifest fields derived from them. */
interface PayloadBuild {
  /** archive-path -> bytes for every `data/*.json` + present asset. */
  entries: Zippable;
  counts: Record<string, number>;
  files: BackupManifest['files'];
  assets: BackupManifest['assets'];
  warnings: string[];
}

/**
 * Serializes the logical data + widget-image assets into the archive entry map
 * and the matching manifest `files`/`assets`/`counts`. This is the content that
 * is either placed directly in the archive (strip/include) or encrypted into a
 * single inner payload (encrypt) — the manifest fields are identical either way
 * because they describe the logical payload.
 */
function buildPayload(data: LogicalData, assets: AssetEntry[]): PayloadBuild {
  const entries: Zippable = {};
  const counts: Record<string, number> = {};
  const files: BackupManifest['files'] = {};
  const warnings: string[] = [];

  // Per-entity JSON files, in the canonical FK-safe order.
  for (const kind of ENTITY_INSERT_ORDER) {
    const rows = data[kind as EntityKind];
    counts[kind] = rows.length;
    const archivePath = DATA_FILE_PATHS[kind as EntityKind];
    const json = JSON.stringify(rows, null, 2);
    const bytes = strToU8(json);
    files[archivePath] = { sha256: sha256(bytes) };
    entries[archivePath] = bytes;
  }

  // Widget-image assets.
  const manifestAssets: BackupManifest['assets'] = [];
  let missingCount = 0;
  for (const asset of assets) {
    if (asset.bytes === null) {
      missingCount += 1;
      manifestAssets.push({
        path: asset.path,
        widgetId: asset.widgetId,
        sha256: null,
        present: false,
      });
      continue;
    }
    entries[asset.path] = asset.bytes;
    manifestAssets.push({
      path: asset.path,
      widgetId: asset.widgetId,
      sha256: sha256(asset.bytes),
      present: true,
    });
  }

  if (missingCount > 0) {
    warnings.push(
      `${missingCount} referenced widget image${missingCount === 1 ? '' : 's'} missing on disk`,
    );
  }

  return { entries, counts, files, assets: manifestAssets, warnings };
}

/**
 * Produces a Backup_Archive from the current database + widget images.
 *
 * Reads each in-scope table via Drizzle (always dropping the admin password
 * hash + session secret — see {@link readLogicalData}), applies the chosen
 * {@link SecretMode} to `widgets.config` secrets, serializes to the logical
 * JSON layout, enumerates widget-image assets, computes SHA-256 checksums, and
 * assembles the ZIP. Returns the archive, warnings, and manifest.
 *
 * Archive layout by secret mode:
 *   - `strip` / `include` — `manifest.json` + plaintext `data/*.json` + assets.
 *   - `encrypt`           — `manifest.json` (plaintext, carrying the KDF/cipher
 *                           params) + a single encrypted {@link PAYLOAD_PATH}
 *                           blob whose plaintext is the inner ZIP of the data +
 *                           assets. The manifest's `files`/`assets` describe the
 *                           INNER payload so validation is unchanged post-decrypt.
 */
export async function exportBackup(db: DbClient, opts: ExportOptions): Promise<ExportResult> {
  const { widgetImageDir, appVersion, schemaMarker } = opts;
  const secretMode: SecretMode = opts.secretMode ?? DEFAULT_SECRET_MODE;

  const data = readLogicalData(db);

  // Apply the widget-config secret policy before anything is serialized.
  let strippedSecretFields: StrippedSecretField[] = [];
  if (secretMode === 'strip') {
    const result = stripWidgetSecrets(data.widgets);
    data.widgets = result.widgets;
    strippedSecretFields = result.stripped;
  }

  const assets = await enumerateAssets(data.widgets, widgetImageDir);
  const payload = buildPayload(data, assets);
  const warnings = [...payload.warnings];

  const manifest: BackupManifest = {
    backupFormatVersion: CURRENT_BACKUP_FORMAT_VERSION,
    appVersion,
    createdAt: new Date().toISOString(),
    schemaMarker,
    secretMode,
    counts: payload.counts,
    files: payload.files,
    assets: payload.assets,
  };
  if (secretMode === 'strip') {
    manifest.strippedSecretFields = strippedSecretFields;
  }

  // The outer archive map: the manifest plus either the plaintext payload
  // entries or a single encrypted blob.
  const outer: Zippable = {};

  if (secretMode === 'encrypt') {
    const passphrase = opts.passphrase ?? '';
    if (passphrase.length === 0) {
      throw new Error('Encrypted backup requested but no passphrase was provided.');
    }
    // Zip the inner payload (data + assets), encrypt the whole blob, and store
    // the ciphertext as the single payload entry. The inner zip is NOT stored
    // compressed-then-encrypted twice: encrypted bytes are incompressible, so
    // the outer zip stores the blob with no useful gain, which is fine.
    const innerZip = zipSync(payload.entries, { level: 6 });
    const { ciphertext, params } = encryptPayload(new Uint8Array(innerZip), passphrase);
    manifest.encryption = params;
    outer[PAYLOAD_PATH] = ciphertext;
  } else {
    // strip / include: plaintext payload entries live directly in the archive.
    Object.assign(outer, payload.entries);
  }

  // The manifest is added last; it is not self-referential in `files`.
  outer[MANIFEST_PATH] = strToU8(JSON.stringify(manifest, null, 2));

  const zipped = zipSync(outer, { level: 6 });
  const archive = Buffer.from(zipped);

  return { archive, warnings, manifest };
}
