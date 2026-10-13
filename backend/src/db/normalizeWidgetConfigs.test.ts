import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from './client.js';
import { migrationsFolder } from './migrate.js';
import { normalizeWidgetConfigs } from './seed.js';

/**
 * Startup normalisation tests (Req 9.2).
 *
 * `normalizeWidgetConfigs` strips the obsolete `conversionMode` /
 * `thresholdValue` keys from every stored widget `config`. It runs after
 * Drizzle applies the schema migrations, so these tests migrate the
 * consolidated baseline schema by replaying the generated `*.sql` files, then
 * run the step — the production runner ordering (migrate → normalise).
 */

interface WidgetConfigRow {
  id: number;
  config: string;
}

/**
 * Applies every generated Drizzle migration by replaying each `*.sql` file
 * (split on drizzle's `--> statement-breakpoint`) in lexical order.
 */
function applyAllMigrations(sqlite: Database.Database): void {
  const files = readdirSync(migrationsFolder)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const raw = readFileSync(path.join(migrationsFolder, file), 'utf8');
    for (const stmt of raw.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed.length > 0) {
        sqlite.exec(trimmed);
      }
    }
  }
}

describe('normalizeWidgetConfigs', () => {
  let dir: string;
  let dbPath: string;
  let sqlite: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-normalize-'));
    dbPath = path.join(dir, 'test.sqlite');
    sqlite = createDb(dbPath).sqlite;
    applyAllMigrations(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Inserts a widget row with the given raw config text and returns its id. */
  function insertWidget(name: string, config: string): number {
    const info = sqlite
      .prepare(`INSERT INTO widgets (name, type, config) VALUES (?, 'static_text', ?)`)
      .run(name, config);
    return Number(info.lastInsertRowid);
  }

  function configOf(id: number): string {
    const row = sqlite.prepare('SELECT id, config FROM widgets WHERE id = ?').get(id) as
      | WidgetConfigRow
      | undefined;
    expect(row, `missing widget ${id}`).toBeDefined();
    return row!.config;
  }

  it('strips exactly conversionMode and thresholdValue, preserving every other key', () => {
    const id = insertWidget(
      'with-both',
      JSON.stringify({
        text: 'hello',
        conversionMode: 'dither',
        thresholdValue: 128,
        fontSize: 24,
      }),
    );

    normalizeWidgetConfigs(sqlite);

    expect(JSON.parse(configOf(id))).toEqual({ text: 'hello', fontSize: 24 });
  });

  it('strips a single present key and leaves the rest', () => {
    const onlyMode = insertWidget(
      'only-mode',
      JSON.stringify({ text: 'a', conversionMode: 'threshold' }),
    );
    const onlyThreshold = insertWidget(
      'only-threshold',
      JSON.stringify({ text: 'b', thresholdValue: 200 }),
    );

    normalizeWidgetConfigs(sqlite);

    expect(JSON.parse(configOf(onlyMode))).toEqual({ text: 'a' });
    expect(JSON.parse(configOf(onlyThreshold))).toEqual({ text: 'b' });
  });

  it('leaves a config without either key byte-for-byte unchanged', () => {
    const original = JSON.stringify({ text: 'untouched', fontSize: 18 });
    const id = insertWidget('clean', original);

    normalizeWidgetConfigs(sqlite);

    expect(configOf(id)).toBe(original);
  });

  it('is idempotent: a second run is a no-op', () => {
    const id = insertWidget(
      'idempotent',
      JSON.stringify({ text: 'x', conversionMode: 'dither', thresholdValue: 10 }),
    );

    normalizeWidgetConfigs(sqlite);
    const afterFirst = configOf(id);
    normalizeWidgetConfigs(sqlite);
    const afterSecond = configOf(id);

    expect(JSON.parse(afterFirst)).toEqual({ text: 'x' });
    expect(afterSecond).toBe(afterFirst);
  });

  it('leaves a malformed (non-JSON) config untouched instead of erroring', () => {
    const malformed = 'not valid json {';
    const id = insertWidget('broken', malformed);

    expect(() => normalizeWidgetConfigs(sqlite)).not.toThrow();
    expect(configOf(id)).toBe(malformed);
  });
});
