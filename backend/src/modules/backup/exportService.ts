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
  WIDGET_IMAGES_ASSET_DIR,
  type BackupManifest,
  type EntityKind,
  type LogicalData,
} from './format.js';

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
 * `widget_previews`, and the Immich cache are intentionally excluded.
 */
function readLogicalData(db: DbClient): LogicalData {
  return {
    settings: db.select().from(schema.settings).all(),
    appConfig: db.select().from(schema.appConfig).all(),
    layouts: db.select().from(schema.layouts).all(),
    dashboards: db.select().from(schema.dashboards).all(),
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

/**
 * Produces a Backup_Archive from the current database + widget images.
 *
 * Reads each in-scope table via Drizzle, serializes to the logical JSON layout,
 * enumerates widget-image assets (marking any missing on disk), computes
 * SHA-256 for each JSON file and present asset, assembles the ZIP with
 * `fflate.zipSync`, and returns the archive, warnings, and manifest.
 */
export async function exportBackup(db: DbClient, opts: ExportOptions): Promise<ExportResult> {
  const { widgetImageDir, appVersion, schemaMarker } = opts;
  const warnings: string[] = [];

  const data = readLogicalData(db);
  const assets = await enumerateAssets(data.widgets, widgetImageDir);

  // The fflate payload: archive-path -> bytes. Directory separators in the key
  // produce nested entries in the resulting ZIP.
  const zippable: Zippable = {};

  const counts: Record<string, number> = {};
  const files: BackupManifest['files'] = {};

  // Per-entity JSON files, in the canonical FK-safe order.
  for (const kind of ENTITY_INSERT_ORDER) {
    const rows = data[kind as EntityKind];
    counts[kind] = rows.length;
    const archivePath = DATA_FILE_PATHS[kind as EntityKind];
    const json = JSON.stringify(rows, null, 2);
    const bytes = strToU8(json);
    files[archivePath] = { sha256: sha256(bytes) };
    zippable[archivePath] = bytes;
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
    zippable[asset.path] = asset.bytes;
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

  const manifest: BackupManifest = {
    backupFormatVersion: CURRENT_BACKUP_FORMAT_VERSION,
    appVersion,
    createdAt: new Date().toISOString(),
    schemaMarker,
    counts,
    files,
    assets: manifestAssets,
  };

  // The manifest is added last; it is not self-referential in `files`.
  zippable[MANIFEST_PATH] = strToU8(JSON.stringify(manifest, null, 2));

  const zipped = zipSync(zippable, { level: 6 });
  const archive = Buffer.from(zipped);

  return { archive, warnings, manifest };
}
