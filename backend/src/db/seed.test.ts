import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from './client.js';
import { migrationsFolder } from './migrate.js';
import { seedBuiltinLayouts } from './seed.js';
import { LAYOUT_TEMPLATE_KEYS, LAYOUT_TEMPLATES } from '../modules/dashboards/layoutTemplates.js';
import { equalShareDividers } from '../modules/layouts/dividers.js';

/**
 * Built-in layout seeding tests (Flexible Layouts).
 *
 * `seedBuiltinLayouts` runs after Drizzle applies the schema migrations, so
 * these tests migrate the consolidated baseline schema by replaying the
 * generated `*.sql` files, then run the seed — exactly the production runner
 * ordering (migrate → seed).
 *
 * Properties covered:
 *   - Property 7 — built-in seeding is idempotent and unique (Req 2.1, 2.2).
 */

interface BuiltinRow {
  id: number;
  name: string;
  builtin_key: string;
  read_only: number;
  base_preset_key: string;
  divider_percentages: string;
}

/**
 * Applies every generated Drizzle migration by replaying each `*.sql` file
 * (split on drizzle's `--> statement-breakpoint`) in lexical (= chronological)
 * order. Reading the directory keeps this resilient to new migrations being
 * added after the consolidated baseline.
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

describe('seedBuiltinLayouts', () => {
  let dir: string;
  let dbPath: string;
  let sqlite: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-seed-'));
    dbPath = path.join(dir, 'test.sqlite');
    sqlite = createDb(dbPath).sqlite;
    applyAllMigrations(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function builtinRows(): BuiltinRow[] {
    return sqlite
      .prepare(
        `SELECT id, name, builtin_key, read_only, base_preset_key, divider_percentages
           FROM layouts
          WHERE builtin_key IS NOT NULL
          ORDER BY builtin_key`,
      )
      .all() as BuiltinRow[];
  }

  it('seeds exactly one read-only row per base preset with equal-share dividers', () => {
    seedBuiltinLayouts(sqlite);

    const rows = builtinRows();
    expect(rows).toHaveLength(LAYOUT_TEMPLATE_KEYS.length);

    for (const key of LAYOUT_TEMPLATE_KEYS) {
      const row = rows.find((r) => r.builtin_key === key);
      expect(row, `missing built-in for ${key}`).toBeDefined();
      // Req 2.2: builtin_key === basePresetKey, read_only set.
      expect(row!.base_preset_key).toBe(key);
      expect(row!.read_only).toBe(1);
      // Req 2.2: name === the preset label.
      expect(row!.name).toBe(LAYOUT_TEMPLATES[key].label);
      // Req 2.3: equal-share dividers.
      expect(JSON.parse(row!.divider_percentages)).toEqual(equalShareDividers(key));
    }
  });

  // Property 7: built-in seeding is idempotent and unique.
  // Feature: flexible-layouts, Property 7: Built-in seeding is idempotent and unique.
  // Validates: Requirements 2.1, 2.2
  it('Property 7: any number of seed invocations yields exactly seven unique built-ins', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 8 }), (invocations) => {
        // Fresh table per run so repeated fast-check iterations stay independent.
        sqlite.exec('DELETE FROM layouts');

        for (let i = 0; i < invocations; i += 1) {
          seedBuiltinLayouts(sqlite);
        }

        const rows = builtinRows();
        // Exactly seven built-ins.
        expect(rows).toHaveLength(LAYOUT_TEMPLATE_KEYS.length);
        // Pairwise-distinct builtin_key values.
        const keys = rows.map((r) => r.builtin_key);
        expect(new Set(keys).size).toBe(keys.length);
        // Every built-in: readOnly = 1 and builtin_key === base_preset_key.
        for (const row of rows) {
          expect(row.read_only).toBe(1);
          expect(row.builtin_key).toBe(row.base_preset_key);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('does not duplicate rows or change ids when re-run after a custom layout is added', () => {
    seedBuiltinLayouts(sqlite);
    const firstIds = builtinRows().map((r) => `${r.builtin_key}:${r.id}`);

    // A custom layout exists alongside the built-ins.
    sqlite
      .prepare(
        `INSERT INTO layouts (name, builtin_key, read_only, base_preset_key, divider_percentages)
         VALUES (?, NULL, 0, ?, ?)`,
      )
      .run('My custom', 'single', JSON.stringify({ columnSizes: [100], rowSizes: [100] }));

    seedBuiltinLayouts(sqlite);

    const secondIds = builtinRows().map((r) => `${r.builtin_key}:${r.id}`);
    // Built-in ids are stable across re-runs; the custom row is untouched.
    expect(secondIds).toEqual(firstIds);
    const customCount = sqlite
      .prepare('SELECT COUNT(*) AS c FROM layouts WHERE builtin_key IS NULL')
      .get() as { c: number };
    expect(customCount.c).toBe(1);
  });
});
