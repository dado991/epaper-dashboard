import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from './client.js';
import { migrationsFolder } from './migrate.js';
import { normalizeDeviceImageFormats } from './seed.js';

/**
 * Startup normalisation of device image formats: the removed 'bmp' becomes
 * 'bmp24' (same bytes, cache kept), 'raw' and unknown values become 'png' and
 * their cached images are dropped so the next request renders a PNG.
 */

function applyAllMigrations(sqlite: Database.Database): void {
  const files = readdirSync(migrationsFolder)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const raw = readFileSync(path.join(migrationsFolder, file), 'utf8');
    for (const stmt of raw.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed.length > 0) sqlite.exec(trimmed);
    }
  }
}

describe('normalizeDeviceImageFormats', () => {
  let dir: string;
  let sqlite: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-formats-'));
    sqlite = createDb(path.join(dir, 'test.sqlite')).sqlite;
    applyAllMigrations(sqlite);
    sqlite.exec(`INSERT INTO dashboards (id, name, orientation) VALUES (1, 'D', 'landscape')`);
  });

  afterEach(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function addDevice(id: number, format: string): void {
    sqlite
      .prepare(
        `INSERT INTO devices (id, name, device_token_hash, resolution_width, resolution_height,
           orientation, image_format) VALUES (?, ?, ?, 800, 480, 'landscape', ?)`,
      )
      .run(id, `dev${id}`, `hash${id}`, format);
    sqlite
      .prepare(
        `INSERT INTO render_cache (dashboard_id, device_id, image_data, data_hash, generated_at)
         VALUES (1, ?, x'01', 'h', '2025-01-01T00:00:00.000Z')`,
      )
      .run(id);
  }

  const format = (id: number) =>
    (sqlite.prepare('SELECT image_format AS f FROM devices WHERE id = ?').get(id) as { f: string })
      .f;
  const cached = (id: number) =>
    (
      sqlite.prepare('SELECT COUNT(*) AS n FROM render_cache WHERE device_id = ?').get(id) as {
        n: number;
      }
    ).n;

  it('maps bmp to bmp24 and keeps its cached image', () => {
    addDevice(1, 'bmp');
    normalizeDeviceImageFormats(sqlite);
    expect(format(1)).toBe('bmp24');
    expect(cached(1)).toBe(1);
  });

  it('maps raw and unknown formats to png and drops their cached images', () => {
    addDevice(1, 'raw');
    addDevice(2, 'tiff');
    normalizeDeviceImageFormats(sqlite);
    expect(format(1)).toBe('png');
    expect(format(2)).toBe('png');
    expect(cached(1)).toBe(0);
    expect(cached(2)).toBe(0);
  });

  it('leaves the standard formats and their caches untouched, and is idempotent', () => {
    ['png', 'jpeg', 'bmp24', 'bmp8'].forEach((f, i) => addDevice(i + 1, f));
    normalizeDeviceImageFormats(sqlite);
    normalizeDeviceImageFormats(sqlite);
    expect([1, 2, 3, 4].map(format)).toEqual(['png', 'jpeg', 'bmp24', 'bmp8']);
    expect([1, 2, 3, 4].map(cached)).toEqual([1, 1, 1, 1]);
  });

  it('gives existing devices the default JPEG quality via the migration', () => {
    addDevice(1, 'jpeg');
    const row = sqlite.prepare('SELECT jpeg_quality AS q FROM devices WHERE id = 1').get() as {
      q: number;
    };
    expect(row.q).toBe(80);
  });
});
