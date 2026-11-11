import { createHash } from 'node:crypto';
import { strToU8, zipSync, type Zippable } from 'fflate';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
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
import { validateArchive } from './validate.js';

// ---------------------------------------------------------------------------
// Validation tests — backup-restore spec, Task 3.2.
//
// Property: "For any Backup_Archive, validation passes only when the manifest
// is present and understood, every declared file and asset checksum matches,
// and every entity reference resolves; a missing asset fails validation in
// strict mode and warns (without failing) in lenient mode, while every
// structural, checksum, and referential error fails validation regardless of
// mode."
//
// Validates: Requirements 5.2, 5.3, 5.4, 5.5, 5.6, 6.2, 6.3, 6.4
//
// Strategy: craft Backup_Archive ZIP buffers directly in-memory (reusing the
// exact on-disk format from format.ts + exportService.ts) so we can build both
// pristine archives and precisely-tampered/malformed fixtures. The in-memory
// builder mirrors exportService.ts byte-for-byte (JSON.stringify(rows, null, 2),
// lowercase-hex SHA-256, manifest shape) so a built archive validates clean.
// ---------------------------------------------------------------------------

/** Computes the lowercase hex SHA-256 of a byte buffer (matches validate.ts). */
function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** An empty LogicalData — the minimal valid payload (all tables empty). */
function emptyData(): LogicalData {
  return {
    settings: [],
    appConfig: [],
    layouts: [],
    dashboards: [],
    widgets: [],
    devices: [],
    devicePages: [],
    dashboardWidgets: [],
    schedules: [],
    events: [],
  };
}

/** A widget-image asset to embed in a built archive. */
interface AssetInput {
  widgetId: number;
  /** File name within {@link WIDGET_IMAGES_ASSET_DIR}, e.g. `1.png`. */
  fileName: string;
  /** Bytes to archive, or null to record a referenced-but-absent asset. */
  bytes: Uint8Array | null;
}

/**
 * The pieces of a built archive, exposed so fixture tests can mutate individual
 * parts (a data file's bytes, the manifest, the asset set) before zipping.
 */
interface ArchiveParts {
  /** archive-path -> bytes for every data/*.json file. */
  dataFiles: Record<string, Uint8Array>;
  /** archive-path -> bytes for every present asset. */
  assetFiles: Record<string, Uint8Array>;
  manifest: BackupManifest;
}

/**
 * Builds the parts of a well-formed Backup_Archive from a LogicalData payload,
 * mirroring exportService.ts exactly: canonical FK-safe data files, correct
 * SHA-256 checksums, and a manifest describing files + assets.
 */
function buildParts(data: LogicalData, assets: AssetInput[] = []): ArchiveParts {
  const dataFiles: Record<string, Uint8Array> = {};
  const files: BackupManifest['files'] = {};
  const counts: Record<string, number> = {};

  for (const kind of ENTITY_INSERT_ORDER) {
    const rows = data[kind as EntityKind];
    counts[kind] = rows.length;
    const archivePath = DATA_FILE_PATHS[kind as EntityKind];
    const bytes = strToU8(JSON.stringify(rows, null, 2));
    dataFiles[archivePath] = bytes;
    files[archivePath] = { sha256: sha256Hex(bytes) };
  }

  const assetFiles: Record<string, Uint8Array> = {};
  const manifestAssets: BackupManifest['assets'] = assets.map((a) => {
    const archivePath = `${WIDGET_IMAGES_ASSET_DIR}/${a.fileName}`;
    if (a.bytes === null) {
      return { path: archivePath, widgetId: a.widgetId, sha256: null, present: false };
    }
    assetFiles[archivePath] = a.bytes;
    return { path: archivePath, widgetId: a.widgetId, sha256: sha256Hex(a.bytes), present: true };
  });

  const manifest: BackupManifest = {
    backupFormatVersion: CURRENT_BACKUP_FORMAT_VERSION,
    appVersion: '9.9.9',
    createdAt: new Date('2025-01-01T00:00:00.000Z').toISOString(),
    schemaMarker: 'test',
    counts,
    files,
    assets: manifestAssets,
  };

  return { dataFiles, assetFiles, manifest };
}

/** Zips the given parts into a Backup_Archive Buffer (manifest + files + assets). */
function zipParts(parts: ArchiveParts): Buffer {
  const zippable: Zippable = {};
  for (const [p, bytes] of Object.entries(parts.dataFiles)) zippable[p] = bytes;
  for (const [p, bytes] of Object.entries(parts.assetFiles)) zippable[p] = bytes;
  zippable[MANIFEST_PATH] = strToU8(JSON.stringify(parts.manifest, null, 2));
  return Buffer.from(zipSync(zippable, { level: 6 }));
}

/** Convenience: build + zip a clean archive from data (and optional assets). */
function buildArchive(data: LogicalData, assets: AssetInput[] = []): Buffer {
  return zipParts(buildParts(data, assets));
}

describe('validateArchive — fixtures', () => {
  it('accepts a well-formed empty archive in both strict and lenient modes', () => {
    const zip = buildArchive(emptyData());

    const strict = validateArchive(zip, { lenientAssets: false });
    expect(strict.ok).toBe(true);
    expect(strict.errors).toEqual([]);
    expect(strict.warnings).toEqual([]);
    expect(strict.manifest?.backupFormatVersion).toBe(CURRENT_BACKUP_FORMAT_VERSION);
    expect(strict.data).toBeDefined();

    const lenient = validateArchive(zip, { lenientAssets: true });
    expect(lenient.ok).toBe(true);
    expect(lenient.errors).toEqual([]);
  });

  it('accepts a populated, referentially-consistent archive', () => {
    const data = emptyData();
    data.layouts = [makeLayout(1)];
    data.dashboards = [makeDashboard(1), makeDashboard(2)];
    data.widgets = [makeWidget(1)];
    data.devices = [makeDevice(1)];
    data.devicePages = [makeDevicePage(1, 1, 1)];
    data.dashboardWidgets = [makeDashboardWidget(1, 1, 0)];
    data.schedules = [makeSchedule(1, 1, 2)];

    const result = validateArchive(buildArchive(data), { lenientAssets: false });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.data?.dashboards.length).toBe(2);
  });

  // ── Structural failures (fail regardless of mode) ───────────────────────

  it('fails on truncated / invalid zip bytes (not a ZIP)', () => {
    const garbage = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xaa, 0x55]);
    for (const lenientAssets of [false, true]) {
      const result = validateArchive(garbage, { lenientAssets });
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => /ZIP/i.test(e))).toBe(true);
    }
  });

  it('fails on a truncated-but-zip-header buffer', () => {
    // A valid archive sliced short: the local-file header is present but the
    // body is cut, so the ZIP cannot be opened.
    const full = buildArchive(emptyData());
    const truncated = full.subarray(0, Math.max(4, Math.floor(full.length / 2)));
    for (const lenientAssets of [false, true]) {
      const result = validateArchive(truncated, { lenientAssets });
      expect(result.ok).toBe(false);
    }
  });

  it('fails when the manifest is missing from the archive', () => {
    const parts = buildParts(emptyData());
    const zippable: Zippable = {};
    for (const [p, bytes] of Object.entries(parts.dataFiles)) zippable[p] = bytes;
    // Deliberately omit MANIFEST_PATH.
    const zip = Buffer.from(zipSync(zippable, { level: 6 }));

    for (const lenientAssets of [false, true]) {
      const result = validateArchive(zip, { lenientAssets });
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => e.includes(MANIFEST_PATH))).toBe(true);
    }
  });

  it('fails when the manifest is not valid JSON', () => {
    const parts = buildParts(emptyData());
    const zippable: Zippable = {};
    for (const [p, bytes] of Object.entries(parts.dataFiles)) zippable[p] = bytes;
    zippable[MANIFEST_PATH] = strToU8('{ this is not json');
    const zip = Buffer.from(zipSync(zippable, { level: 6 }));

    for (const lenientAssets of [false, true]) {
      const result = validateArchive(zip, { lenientAssets });
      expect(result.ok).toBe(false);
    }
  });

  it('fails on an unsupported (too-new) format version', () => {
    const parts = buildParts(emptyData());
    parts.manifest.backupFormatVersion = 999;
    const zip = zipParts(parts);

    for (const lenientAssets of [false, true]) {
      const result = validateArchive(zip, { lenientAssets });
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => /format version 999/.test(e))).toBe(true);
    }
  });

  it('fails on an invalid (below-range) format version', () => {
    const parts = buildParts(emptyData());
    parts.manifest.backupFormatVersion = 0;
    const zip = zipParts(parts);

    const result = validateArchive(zip, { lenientAssets: true });
    expect(result.ok).toBe(false);
  });

  it('fails when a required data file is missing from the archive', () => {
    const parts = buildParts(emptyData());
    // Drop one required data file's bytes but keep it declared in the manifest.
    delete parts.dataFiles[DATA_FILE_PATHS.widgets];
    const zip = zipParts(parts);

    for (const lenientAssets of [false, true]) {
      const result = validateArchive(zip, { lenientAssets });
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => e.includes(DATA_FILE_PATHS.widgets))).toBe(true);
    }
  });

  it('fails when a required data file is not declared in the manifest', () => {
    const parts = buildParts(emptyData());
    // Remove the declaration AND the bytes for a required file.
    delete parts.manifest.files[DATA_FILE_PATHS.schedules];
    delete parts.dataFiles[DATA_FILE_PATHS.schedules];
    const zip = zipParts(parts);

    const result = validateArchive(zip, { lenientAssets: true });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes(DATA_FILE_PATHS.schedules))).toBe(true);
  });

  // ── Checksum failures (fail regardless of mode) ─────────────────────────

  it('fails when a data file is tampered after the manifest is written', () => {
    const parts = buildParts(emptyData());
    // Mutate the bytes of a data file without updating its recorded checksum.
    parts.dataFiles[DATA_FILE_PATHS.dashboards] = strToU8('[{"id":42,"tampered":true}]');
    const zip = zipParts(parts);

    for (const lenientAssets of [false, true]) {
      const result = validateArchive(zip, { lenientAssets });
      expect(result.ok).toBe(false);
      expect(
        result.errors.some(
          (e) => /checksum mismatch/i.test(e) && e.includes(DATA_FILE_PATHS.dashboards),
        ),
      ).toBe(true);
    }
  });

  it('fails when a present asset is tampered after the manifest is written', () => {
    const data = emptyData();
    data.widgets = [makeWidget(1)];
    const asset: AssetInput = { widgetId: 1, fileName: '1.png', bytes: pngBytes(1) };
    const parts = buildParts(data, [asset]);
    const assetPath = `${WIDGET_IMAGES_ASSET_DIR}/1.png`;
    // Corrupt the asset bytes; manifest still records the original checksum.
    parts.assetFiles[assetPath] = pngBytes(99);
    const zip = zipParts(parts);

    for (const lenientAssets of [false, true]) {
      const result = validateArchive(zip, { lenientAssets });
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => /checksum mismatch for asset/i.test(e))).toBe(true);
    }
  });

  // ── Referential-integrity failures (fail regardless of mode) ────────────

  it('fails on a dangling device_page -> device reference regardless of mode', () => {
    const data = emptyData();
    data.layouts = [makeLayout(1)];
    data.dashboards = [makeDashboard(1)];
    // device_page references device 7, which does not exist.
    data.devices = [];
    data.devicePages = [makeDevicePage(1, 7, 1)];
    const zip = buildArchive(data);

    for (const lenientAssets of [false, true]) {
      const result = validateArchive(zip, { lenientAssets });
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => /missing device 7/.test(e))).toBe(true);
    }
  });

  it('fails on a dangling schedule -> device_page reference regardless of mode', () => {
    const data = emptyData();
    data.layouts = [makeLayout(1)];
    data.dashboards = [makeDashboard(1)];
    // schedule references page 5 and dashboard 1; page 5 does not exist.
    data.schedules = [makeSchedule(1, 5, 1)];
    const zip = buildArchive(data);

    for (const lenientAssets of [false, true]) {
      const result = validateArchive(zip, { lenientAssets });
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => /missing device_page 5/.test(e))).toBe(true);
    }
  });

  it('fails on a dangling dashboard_widget -> widget reference regardless of mode', () => {
    const data = emptyData();
    data.layouts = [makeLayout(1)];
    data.dashboards = [makeDashboard(1)];
    data.widgets = []; // widget 1 referenced below does not exist
    data.dashboardWidgets = [makeDashboardWidget(1, 1, 0)];
    const zip = buildArchive(data);

    for (const lenientAssets of [false, true]) {
      const result = validateArchive(zip, { lenientAssets });
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => /missing widget 1/.test(e))).toBe(true);
    }
  });

  // ── Asset presence: strict error vs lenient warning (Req 6.2, 6.3) ──────

  it('downgrades a missing asset to a warning in lenient mode but fails in strict mode', () => {
    const data = emptyData();
    data.widgets = [makeWidget(1)];
    // Asset referenced by widget 1 but absent from the archive (present:false).
    const asset: AssetInput = { widgetId: 1, fileName: '1.png', bytes: null };
    const zip = buildArchive(data, [asset]);

    const strict = validateArchive(zip, { lenientAssets: false });
    expect(strict.ok).toBe(false);
    expect(strict.errors.some((e) => /missing from the backup/.test(e))).toBe(true);
    expect(strict.warnings).toEqual([]);

    const lenient = validateArchive(zip, { lenientAssets: true });
    expect(lenient.ok).toBe(true);
    expect(lenient.errors).toEqual([]);
    expect(lenient.warnings.some((w) => /missing from the backup/.test(w))).toBe(true);
  });

  it('still fails in lenient mode when a structural error accompanies a missing asset', () => {
    const data = emptyData();
    data.widgets = [makeWidget(1)];
    const asset: AssetInput = { widgetId: 1, fileName: '1.png', bytes: null };
    const parts = buildParts(data, [asset]);
    // Also bump to an unsupported version: lenient must NOT rescue this.
    parts.manifest.backupFormatVersion = 999;
    const zip = zipParts(parts);

    const lenient = validateArchive(zip, { lenientAssets: true });
    expect(lenient.ok).toBe(false);
    expect(lenient.errors.some((e) => /format version 999/.test(e))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Row factories — minimal rows matching the Drizzle $inferSelect shapes the
// validator's referential-integrity check reads (only FK-relevant fields need
// be accurate; the validator ignores the rest).
// ---------------------------------------------------------------------------

/**
 * The single built-in layout every fixture dashboard references. v2 archives
 * require each dashboard's `layoutId` to resolve to a layout in the backup, so
 * fixtures include this layout (id 1) whenever they include any dashboard.
 */
function makeLayout(id: number): LogicalData['layouts'][number] {
  return {
    id,
    name: 'Single',
    builtinKey: 'single',
    readOnly: 1,
    basePresetKey: 'single',
    dividerPercentages: JSON.stringify({ columnSizes: [100], rowSizes: [100] }),
  };
}

function makeDashboard(id: number): LogicalData['dashboards'][number] {
  return {
    id,
    name: `Dashboard ${id}`,
    orientation: 'landscape',
    boxBorderStyle: 'none',
    boxBorderWidth: 1,
    boxBorderColor: '#000000',
    boxBackground: 'transparent',
    refreshIntervalSeconds: 10800,
    // v2 archives require a resolvable layout reference; fixtures that add a
    // dashboard also add the matching layout (id 1) via makeLayout.
    layoutId: 1,
  };
}

function makeWidget(id: number): LogicalData['widgets'][number] {
  return {
    id,
    name: `Widget ${id}`,
    type: 'static_image',
    config: JSON.stringify({ imageSourceMode: 'url' }),
    minFetchIntervalSeconds: 10800,
    lastFetchedAt: null,
    lastDataJson: null,
    lastFetchStatus: null,
    lastSuccessAt: null,
    nextRetryAt: null,
    fetchErrorCount: 0,
  };
}

function makeDevice(id: number): LogicalData['devices'][number] {
  return {
    id,
    name: `Device ${id}`,
    deviceTokenHash: `hash-${id}`,
    resolutionWidth: 800,
    resolutionHeight: 480,
    orientation: 'landscape',
    colorModel: '1bit-mono',
    conversionAlgorithm: 'dither',
    conversionThreshold: 128,
    imageFormat: 'png',
    jpegQuality: 80,
    screenType: null,
    renderMode: 'lazy',
    minRenderIntervalSeconds: 300,
    createdAt: '2025-01-01T00:00:00.000Z',
  };
}

function makeDevicePage(
  id: number,
  deviceId: number,
  defaultDashboardId: number,
  pageOrder = 0,
): LogicalData['devicePages'][number] {
  return { id, deviceId, pageOrder, defaultDashboardId };
}

function makeDashboardWidget(
  dashboardId: number,
  widgetId: number,
  slotIndex: number,
): LogicalData['dashboardWidgets'][number] {
  return { dashboardId, widgetId, slotIndex };
}

function makeSchedule(
  id: number,
  pageId: number,
  dashboardId: number,
): LogicalData['schedules'][number] {
  return {
    id,
    pageId,
    dashboardId,
    daysOfWeek: null,
    startTime: null,
    endTime: null,
    priority: 0,
    isActive: 1,
  };
}

/** Deterministic PNG-ish bytes seeded by a number (distinct per seed). */
function pngBytes(seed: number): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, seed & 0xff, (seed >> 8) & 0xff, 1, 2, 3]);
}

// ---------------------------------------------------------------------------
// Property-based test (fast-check) — referential integrity over randomized FK
// graphs.
//
// Property: for any generated FK graph, validateArchive passes iff every entity
// reference resolves (and checksums match, which they do for a cleanly-built
// archive); it fails when any reference is dangling. Mode (strict/lenient) does
// NOT affect the referential outcome: these archives carry no missing assets,
// so lenient and strict agree.
// ---------------------------------------------------------------------------

interface FkGraph {
  dashboardIds: number[];
  widgetIds: number[];
  deviceIds: number[];
  // device_pages: (id, deviceId, dashboardId) — may dangle on either FK
  pages: Array<{ id: number; deviceId: number; dashboardId: number }>;
  // dashboard_widgets: (dashboardId, widgetId, slot) — may dangle on either FK
  dws: Array<{ dashboardId: number; widgetId: number; slot: number }>;
  // schedules: (id, pageId, dashboardId) — may dangle on either FK
  schedules: Array<{ id: number; pageId: number; dashboardId: number }>;
}

/**
 * Determines whether an FK graph is fully referentially consistent — the exact
 * predicate the validator's checkReferentialIntegrity enforces.
 */
function isConsistent(g: FkGraph): boolean {
  const dash = new Set(g.dashboardIds);
  const wid = new Set(g.widgetIds);
  const dev = new Set(g.deviceIds);
  const pageIds = new Set(g.pages.map((p) => p.id));

  for (const p of g.pages) {
    if (!dev.has(p.deviceId)) return false;
    if (!dash.has(p.dashboardId)) return false;
  }
  for (const d of g.dws) {
    if (!dash.has(d.dashboardId)) return false;
    if (!wid.has(d.widgetId)) return false;
  }
  for (const s of g.schedules) {
    if (!pageIds.has(s.pageId)) return false;
    if (!dash.has(s.dashboardId)) return false;
  }
  return true;
}

/** Builds LogicalData from an FK graph (used to construct the archive). */
function graphToData(g: FkGraph): LogicalData {
  const data = emptyData();
  // v2 archives require every dashboard's layoutId to resolve. makeDashboard
  // points every dashboard at layout id 1, so include that layout whenever the
  // graph has any dashboards.
  data.layouts = g.dashboardIds.length > 0 ? [makeLayout(1)] : [];
  data.dashboards = g.dashboardIds.map((id) => makeDashboard(id));
  data.widgets = g.widgetIds.map((id) => makeWidget(id));
  data.devices = g.deviceIds.map((id) => makeDevice(id));
  data.devicePages = g.pages.map((p, i) => makeDevicePage(p.id, p.deviceId, p.dashboardId, i));
  data.dashboardWidgets = g.dws.map((d) => makeDashboardWidget(d.dashboardId, d.widgetId, d.slot));
  data.schedules = g.schedules.map((s) => makeSchedule(s.id, s.pageId, s.dashboardId));
  return data;
}

/**
 * Generates FK graphs that are a mix of consistent and intentionally-dangling.
 * Child FK selectors draw from a pool that includes BOTH existing parent ids
 * and out-of-range ids, so dangling references arise naturally and often.
 */
function fkGraphArb(): fc.Arbitrary<FkGraph> {
  // Parent id pools are contiguous 1..n (matching exported autoincrement ids).
  return fc
    .record({
      dashboardCount: fc.integer({ min: 0, max: 4 }),
      widgetCount: fc.integer({ min: 0, max: 4 }),
      deviceCount: fc.integer({ min: 0, max: 3 }),
      pageCount: fc.integer({ min: 0, max: 5 }),
      dwCount: fc.integer({ min: 0, max: 6 }),
      scheduleCount: fc.integer({ min: 0, max: 5 }),
      // FK selectors: ids in 0..6 — may land outside the parent pool (dangling).
      pageDevSel: fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 5 }),
      pageDashSel: fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 5 }),
      dwDashSel: fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 6 }),
      dwWidgetSel: fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 6 }),
      schedPageSel: fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 5 }),
      schedDashSel: fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 5 }),
    })
    .map((raw) => {
      const dashboardIds = Array.from({ length: raw.dashboardCount }, (_v, i) => i + 1);
      const widgetIds = Array.from({ length: raw.widgetCount }, (_v, i) => i + 1);
      const deviceIds = Array.from({ length: raw.deviceCount }, (_v, i) => i + 1);

      const pages = Array.from({ length: raw.pageCount }, (_v, i) => ({
        id: i + 1,
        deviceId: raw.pageDevSel[i] ?? 1,
        dashboardId: raw.pageDashSel[i] ?? 1,
      }));
      const pageIds = pages.map((p) => p.id);

      const dws: FkGraph['dws'] = [];
      const perDashSlot = new Map<number, number>();
      for (let i = 0; i < raw.dwCount; i++) {
        const dashboardId = raw.dwDashSel[i] ?? 1;
        const widgetId = raw.dwWidgetSel[i] ?? 1;
        // PK is (dashboardId, slotIndex); keep slots unique per dashboardId.
        const slot = perDashSlot.get(dashboardId) ?? 0;
        perDashSlot.set(dashboardId, slot + 1);
        dws.push({ dashboardId, widgetId, slot });
      }

      const schedules = Array.from({ length: raw.scheduleCount }, (_v, i) => ({
        id: i + 1,
        pageId: raw.schedPageSel[i] ?? pageIds[0] ?? 1,
        dashboardId: raw.schedDashSel[i] ?? 1,
      }));

      return { dashboardIds, widgetIds, deviceIds, pages, dws, schedules } satisfies FkGraph;
    });
}

describe('validateArchive — property: validation passes iff all references resolve', () => {
  it('passes exactly when the FK graph is referentially consistent, in both modes', () => {
    fc.assert(
      fc.property(fkGraphArb(), fc.boolean(), (graph, lenientAssets) => {
        const zip = buildArchive(graphToData(graph));
        const result = validateArchive(zip, { lenientAssets });

        const consistent = isConsistent(graph);
        // The archive carries no assets, so the referential outcome is the sole
        // determinant and is mode-independent.
        expect(result.ok).toBe(consistent);
        if (consistent) {
          expect(result.errors).toEqual([]);
        } else {
          expect(result.errors.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('a consistent graph with a dangling reference introduced always fails', () => {
    fc.assert(
      fc.property(fkGraphArb(), (graph) => {
        // Start from a guaranteed-consistent graph: keep only resolvable refs.
        const dash = new Set(graph.dashboardIds);
        const wid = new Set(graph.widgetIds);
        const dev = new Set(graph.deviceIds);
        const consistentPages = graph.pages.filter(
          (p) => dev.has(p.deviceId) && dash.has(p.dashboardId),
        );
        const pageIds = new Set(consistentPages.map((p) => p.id));
        const consistentDws = graph.dws.filter(
          (d) => dash.has(d.dashboardId) && wid.has(d.widgetId),
        );
        const consistentScheds = graph.schedules.filter(
          (s) => pageIds.has(s.pageId) && dash.has(s.dashboardId),
        );
        const base: FkGraph = {
          ...graph,
          pages: consistentPages,
          dws: consistentDws,
          schedules: consistentScheds,
        };
        // Sanity: the pruned graph is consistent and validates.
        expect(isConsistent(base)).toBe(true);
        expect(validateArchive(buildArchive(graphToData(base)), { lenientAssets: false }).ok).toBe(
          true,
        );

        // Introduce one guaranteed-dangling reference: a dashboard_widget whose
        // widgetId is far outside any pool (and a dashboard that exists, or 1).
        const danglingWidgetId = 10_000;
        const anchorDashboardId = base.dashboardIds[0] ?? 1;
        const perDashSlot = new Map<number, number>();
        for (const d of base.dws) {
          perDashSlot.set(d.dashboardId, (perDashSlot.get(d.dashboardId) ?? -1) + 1);
        }
        const nextSlot = (perDashSlot.get(anchorDashboardId) ?? -1) + 1;
        const broken: FkGraph = {
          ...base,
          // Ensure the anchor dashboard exists so only the widget FK dangles
          // (when there were zero dashboards, dashboard FK dangles too — still a fail).
          dws: [
            ...base.dws,
            { dashboardId: anchorDashboardId, widgetId: danglingWidgetId, slot: nextSlot },
          ],
        };
        const result = validateArchive(buildArchive(graphToData(broken)), { lenientAssets: true });
        expect(result.ok).toBe(false);
      }),
      { numRuns: 200 },
    );
  });
});
