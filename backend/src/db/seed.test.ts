import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from './client.js';
import { migrationsFolder } from './migrate.js';
import { backfillDashboardLayouts, seedBuiltinLayouts } from './seed.js';
import { LAYOUT_TEMPLATE_KEYS, LAYOUT_TEMPLATES } from '../modules/dashboards/layoutTemplates.js';
import { equalShareDividers } from '../modules/layouts/dividers.js';

/**
 * Seed + backfill tests (Flexible Layouts task 3).
 *
 * These exercise `seedBuiltinLayouts` / `backfillDashboardLayouts` directly on
 * a schema that still carries the former `dashboards.layout_template` column
 * (the column-drop migration lands in a later task), so we migrate the schema
 * via Drizzle and then run the data functions — exactly the production runner
 * ordering.
 *
 * Properties covered:
 *   - Property 7  — built-in seeding is idempotent and unique (Req 2.1, 2.2).
 *   - Property 19 — backfill maps every dashboard to its matching built-in
 *                   (Req 9.1, 9.2, 9.4, 13.1).
 *   - Property 20 — backfill aborts + rolls back on an unmapped dashboard
 *                   (Req 9.5, 13.2).
 */

interface BuiltinRow {
  id: number;
  name: string;
  builtin_key: string;
  read_only: number;
  base_preset_key: string;
  divider_percentages: string;
}

interface DashboardRow {
  id: number;
  layout_id: number | null;
  layout_template: string | null;
}

/**
 * Applies the generated Drizzle migrations up to (but NOT including) the
 * migration that drops `dashboards.layout_template`, by replaying every
 * `*.sql` file (split on drizzle's `--> statement-breakpoint`).
 *
 * The seed/backfill functions operate on the *pre-drop* schema — backfill
 * reads the former `layout_template` to resolve each dashboard's `layout_id`
 * (and is a no-op once the column is gone). Replaying migrations only up to
 * just before the drop reproduces exactly the schema state these functions run
 * against in production (migrate → seed → backfill, then the drop lands after).
 * The seed/backfill themselves are invoked explicitly by the tests, not here.
 */
function applyMigrationsBeforeLayoutTemplateDrop(sqlite: Database.Database): void {
  // Replay migrations in lexical (= chronological) order from the journal dir.
  // Reading the directory keeps this resilient to new migrations being added.
  const files = readdirSync(migrationsFolder)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const raw = readFileSync(path.join(migrationsFolder, file), 'utf8');
    // Stop before the drop migration so the former `layout_template` column is
    // still present for the backfill under test.
    if (/DROP COLUMN\s+`?layout_template`?/i.test(raw)) {
      break;
    }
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
    applyMigrationsBeforeLayoutTemplateDrop(sqlite);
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

describe('backfillDashboardLayouts', () => {
  let dir: string;
  let dbPath: string;
  let sqlite: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-backfill-'));
    dbPath = path.join(dir, 'test.sqlite');
    sqlite = createDb(dbPath).sqlite;
    applyMigrationsBeforeLayoutTemplateDrop(sqlite);
    seedBuiltinLayouts(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function insertDashboard(id: number, layoutTemplate: string | null): void {
    sqlite
      .prepare(
        `INSERT INTO dashboards (id, name, layout_template, orientation)
         VALUES (?, ?, ?, 'landscape')`,
      )
      .run(id, `dashboard-${id}`, layoutTemplate);
  }

  function dashboards(): DashboardRow[] {
    return sqlite
      .prepare('SELECT id, layout_id, layout_template FROM dashboards ORDER BY id')
      .all() as DashboardRow[];
  }

  function builtinIdFor(key: string): number {
    const row = sqlite.prepare('SELECT id FROM layouts WHERE builtin_key = ?').get(key) as {
      id: number;
    };
    return row.id;
  }

  it('is a no-op when every dashboard already has a layout_id', () => {
    const singleId = builtinIdFor('single');
    insertDashboard(1, 'single');
    sqlite.prepare('UPDATE dashboards SET layout_id = ? WHERE id = 1').run(singleId);

    expect(() => backfillDashboardLayouts(sqlite)).not.toThrow();
    expect(dashboards()[0]!.layout_id).toBe(singleId);
  });

  // Property 19: backfill maps every existing dashboard to its matching built-in.
  // Feature: flexible-layouts, Property 19: Backfill maps every existing dashboard to its matching built-in.
  // Validates: Requirements 9.1, 9.2, 9.4, 13.1
  it('Property 19: maps every dashboard to the built-in whose key equals its former layout_template', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...LAYOUT_TEMPLATE_KEYS), { minLength: 1, maxLength: 12 }),
        (templates) => {
          // Fresh dashboards per iteration.
          sqlite.exec('DELETE FROM dashboards');
          templates.forEach((template, index) => insertDashboard(index + 1, template));

          backfillDashboardLayouts(sqlite);

          const rows = dashboards();
          expect(rows).toHaveLength(templates.length);
          rows.forEach((row, index) => {
            const expectedTemplate = templates[index]!;
            // Non-null, mapped to the matching built-in id (Req 9.1, 9.4, 13.1).
            expect(row.layout_id).toBe(builtinIdFor(expectedTemplate));
          });
          // No dashboard left unresolved (Req 9.2).
          expect(rows.every((r) => r.layout_id !== null)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('backfills a mix of presets to the correct built-in ids', () => {
    insertDashboard(1, 'single');
    insertDashboard(2, '2x2');
    insertDashboard(3, '1large2small');

    backfillDashboardLayouts(sqlite);

    const rows = dashboards();
    expect(rows[0]!.layout_id).toBe(builtinIdFor('single'));
    expect(rows[1]!.layout_id).toBe(builtinIdFor('2x2'));
    expect(rows[2]!.layout_id).toBe(builtinIdFor('1large2small'));
  });

  // Property 20: backfill aborts on an unmapped dashboard, committing nothing.
  // Feature: flexible-layouts, Property 20: Backfill aborts on an unmapped dashboard, committing nothing.
  // Validates: Requirements 9.5, 13.2
  it('Property 20: aborts and rolls back when any dashboard is null/empty/unmapped', () => {
    // The live `dashboards.layout_template` column is NOT NULL, so a null
    // former value is unreachable through the schema; empty-string and
    // unmapped non-empty values are the reachable "bad" cases (Req 13.2). The
    // null guard in the function is covered separately against a table that
    // permits nulls.
    const badValues = fc.oneof(
      fc.constant(''),
      // Any non-empty string that is NOT one of the seven built-in keys.
      fc
        .string({ minLength: 1, maxLength: 20 })
        .filter((s) => !(LAYOUT_TEMPLATE_KEYS as readonly string[]).includes(s)),
    );

    fc.assert(
      fc.property(
        // At least one good preset, plus exactly one bad value placed somewhere.
        fc.array(fc.constantFrom(...LAYOUT_TEMPLATE_KEYS), { minLength: 1, maxLength: 6 }),
        badValues,
        fc.nat(),
        (goodTemplates, bad, insertAt) => {
          sqlite.exec('DELETE FROM dashboards');

          const position = insertAt % (goodTemplates.length + 1);
          const templates: Array<string | null> = [...goodTemplates];
          templates.splice(position, 0, bad);
          templates.forEach((template, index) => insertDashboard(index + 1, template));

          // Backfill aborts with a message identifying the offending dashboard.
          expect(() => backfillDashboardLayouts(sqlite)).toThrow(/dashboard \d+/);

          // Rollback: EVERY layout_id is still null and layout_template is
          // unchanged (Req 13.2) — nothing committed.
          const rows = dashboards();
          expect(rows.every((r) => r.layout_id === null)).toBe(true);
          rows.forEach((row, index) => {
            expect(row.layout_template).toBe(templates[index]);
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it('error message carries the offending dashboard id and value for an unmapped template', () => {
    insertDashboard(1, 'single');
    insertDashboard(2, 'nonexistent-preset');

    expect(() => backfillDashboardLayouts(sqlite)).toThrow(/dashboard 2/);
    expect(() => backfillDashboardLayouts(sqlite)).toThrow(/nonexistent-preset/);

    // Rolled back: dashboard 1 was NOT committed despite being mappable.
    const rows = dashboards();
    expect(rows.every((r) => r.layout_id === null)).toBe(true);
  });

  it('aborts on an empty-string layout_template, committing nothing', () => {
    insertDashboard(1, '');

    expect(() => backfillDashboardLayouts(sqlite)).toThrow(/null\/empty/);
    expect(dashboards()[0]!.layout_id).toBeNull();
  });

  // The live schema forbids a null layout_template (NOT NULL), but the backfill
  // guard defends against it anyway. Exercise that branch against a rebuilt
  // dashboards table that permits nulls, so the defensive path stays covered.
  it('aborts on a null layout_template (defensive guard), committing nothing', () => {
    sqlite.exec('DROP TABLE dashboards');
    sqlite.exec(
      `CREATE TABLE dashboards (
         id integer PRIMARY KEY AUTOINCREMENT,
         name text NOT NULL,
         layout_template text,
         orientation text NOT NULL,
         layout_id integer REFERENCES layouts(id)
       )`,
    );
    sqlite
      .prepare(
        `INSERT INTO dashboards (id, name, layout_template, orientation) VALUES (?, ?, ?, ?)`,
      )
      .run(1, 'legacy', null, 'landscape');

    expect(() => backfillDashboardLayouts(sqlite)).toThrow(/null\/empty/);
    const row = sqlite.prepare('SELECT layout_id FROM dashboards WHERE id = 1').get() as {
      layout_id: number | null;
    };
    expect(row.layout_id).toBeNull();
  });
});
