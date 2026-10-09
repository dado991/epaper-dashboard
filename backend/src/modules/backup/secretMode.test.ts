import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import { exportBackup } from './exportService.js';
import { DATA_FILE_PATHS, MANIFEST_PATH, PAYLOAD_PATH, type BackupManifest } from './format.js';
import { validateArchive } from './validate.js';

/**
 * Secret-handling across the three backup modes (strip / encrypt / include),
 * plus the always-on exclusions (admin password hash + session secret) and the
 * encrypted round-trip through the validator.
 */

const EXPORT_OPTS = { appVersion: '1.0.0-test', schemaMarker: 'test' };

function unzip(archive: Buffer): Record<string, Uint8Array> {
  return unzipSync(new Uint8Array(archive));
}

function readJson<T>(entries: Record<string, Uint8Array>, archivePath: string): T {
  return JSON.parse(strFromU8(entries[archivePath]!)) as T;
}

function readManifest(archive: Buffer): BackupManifest {
  return readJson<BackupManifest>(unzip(archive), MANIFEST_PATH);
}

describe('export secret modes', () => {
  let db: DbClient;
  let cleanupDb: () => void;
  let imageDir: string;
  let financeWidgetId: number;

  beforeEach(() => {
    const t = createTestDb();
    db = t.db;
    cleanupDb = t.cleanup;
    imageDir = mkdtempSync(path.join(tmpdir(), 'epaper-secretmode-'));

    // A dashboard + a finance widget carrying a secret apiKey.
    const [dashboard] = db
      .insert(schema.dashboards)
      .values({ name: 'Home', layoutId: 1, orientation: 'landscape' })
      .returning()
      .all();
    const [widget] = db
      .insert(schema.widgets)
      .values({
        name: 'Portfolio',
        type: 'finance',
        config: JSON.stringify({ apiKey: 'TOP-SECRET-KEY', holdings: [{ symbol: 'AAPL' }] }),
      })
      .returning()
      .all();
    financeWidgetId = widget!.id;
    db.insert(schema.dashboardWidgets)
      .values({ dashboardId: dashboard!.id, widgetId: widget!.id, slotIndex: 0 })
      .run();

    // Settings row with an admin hash + a session_secret app_config row.
    db.insert(schema.settings)
      .values({
        id: 1,
        adminUsername: 'admin',
        adminPasswordHash: 'argon2-hash-value',
        timezone: 'UTC',
        unitSystem: 'metric',
      })
      .run();
    db.insert(schema.appConfig)
      .values({ key: 'session_secret', value: 'super-secret-signing-key' })
      .run();
  });

  afterEach(() => {
    cleanupDb();
    rmSync(imageDir, { recursive: true, force: true });
  });

  it('always drops the admin password hash and the session secret (every mode)', async () => {
    for (const secretMode of ['strip', 'include'] as const) {
      const { archive } = await exportBackup(db, {
        ...EXPORT_OPTS,
        widgetImageDir: imageDir,
        secretMode,
      });
      const entries = unzip(archive);
      const settings = readJson<Array<{ adminPasswordHash: string }>>(
        entries,
        DATA_FILE_PATHS.settings,
      );
      expect(settings[0]!.adminPasswordHash).toBe('');
      const appConfig = readJson<Array<{ key: string }>>(entries, DATA_FILE_PATHS.appConfig);
      expect(appConfig.some((r) => r.key === 'session_secret')).toBe(false);
    }
  });

  it('strip mode blanks widget secrets and records them in the manifest', async () => {
    const { archive } = await exportBackup(db, {
      ...EXPORT_OPTS,
      widgetImageDir: imageDir,
      secretMode: 'strip',
    });
    const entries = unzip(archive);
    const widgets = readJson<Array<{ id: number; config: string }>>(
      entries,
      DATA_FILE_PATHS.widgets,
    );
    expect(JSON.parse(widgets[0]!.config).apiKey).toBe('');

    const manifest = readManifest(archive);
    expect(manifest.secretMode).toBe('strip');
    expect(manifest.strippedSecretFields).toEqual([
      { widgetId: financeWidgetId, widgetType: 'finance', field: 'apiKey' },
    ]);
    // The archive validates cleanly (lenient assets — no image on disk).
    expect(validateArchive(archive, { lenientAssets: true }).ok).toBe(true);
  });

  it('include mode keeps the widget secret in clear text', async () => {
    const { archive } = await exportBackup(db, {
      ...EXPORT_OPTS,
      widgetImageDir: imageDir,
      secretMode: 'include',
    });
    const entries = unzip(archive);
    const widgets = readJson<Array<{ config: string }>>(entries, DATA_FILE_PATHS.widgets);
    expect(JSON.parse(widgets[0]!.config).apiKey).toBe('TOP-SECRET-KEY');
    const manifest = readManifest(archive);
    expect(manifest.secretMode).toBe('include');
    expect(manifest.strippedSecretFields).toBeUndefined();
  });

  it('default mode (no secretMode) strips', async () => {
    const { archive } = await exportBackup(db, { ...EXPORT_OPTS, widgetImageDir: imageDir });
    expect(readManifest(archive).secretMode).toBe('strip');
  });

  describe('encrypt mode', () => {
    it('requires a passphrase', async () => {
      await expect(
        exportBackup(db, { ...EXPORT_OPTS, widgetImageDir: imageDir, secretMode: 'encrypt' }),
      ).rejects.toThrow(/passphrase/i);
    });

    it('hides the payload (no plaintext data files, keys not leaked) yet keeps the secret inside', async () => {
      const { archive } = await exportBackup(db, {
        ...EXPORT_OPTS,
        widgetImageDir: imageDir,
        secretMode: 'encrypt',
        passphrase: 'hunter2',
      });
      const entries = unzip(archive);
      // Only the manifest + the encrypted blob are present at the outer level.
      expect(entries[PAYLOAD_PATH]).toBeDefined();
      expect(entries[DATA_FILE_PATHS.widgets]).toBeUndefined();
      // The raw archive bytes must not contain the plaintext secret.
      expect(archive.toString('latin1')).not.toContain('TOP-SECRET-KEY');

      const manifest = readManifest(archive);
      expect(manifest.secretMode).toBe('encrypt');
      expect(manifest.encryption).toBeDefined();
    });

    it('validates + decrypts with the right passphrase; the inner widget secret survives', async () => {
      const { archive } = await exportBackup(db, {
        ...EXPORT_OPTS,
        widgetImageDir: imageDir,
        secretMode: 'encrypt',
        passphrase: 'hunter2',
      });

      const result = validateArchive(archive, { lenientAssets: true, passphrase: 'hunter2' });
      expect(result.ok).toBe(true);
      const widget = result.data!.widgets.find((w) => w.id === financeWidgetId)!;
      expect(JSON.parse(widget.config).apiKey).toBe('TOP-SECRET-KEY');
    });

    it('fails validation with a wrong or missing passphrase', async () => {
      const { archive } = await exportBackup(db, {
        ...EXPORT_OPTS,
        widgetImageDir: imageDir,
        secretMode: 'encrypt',
        passphrase: 'hunter2',
      });

      const wrong = validateArchive(archive, { lenientAssets: true, passphrase: 'nope' });
      expect(wrong.ok).toBe(false);
      expect(wrong.errors.join(' ')).toMatch(/decrypt|passphrase/i);

      const missing = validateArchive(archive, { lenientAssets: true });
      expect(missing.ok).toBe(false);
    });
  });
});
