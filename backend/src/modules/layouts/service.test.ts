import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import {
  LAYOUT_TEMPLATES,
  LAYOUT_TEMPLATE_KEYS,
  type LayoutTemplateKey,
} from '../dashboards/layoutTemplates.js';
import { equalShareDividers, MIN_TRACK_PERCENT, type DividerPercentages } from './dividers.js';
import {
  createLayout,
  deleteLayout,
  getLayout,
  getLayoutReferences,
  InvalidBasePresetError,
  InvalidDividerPercentagesError,
  InvalidLayoutNameError,
  LayoutInUseError,
  LayoutNotFoundError,
  LayoutReadOnlyError,
  listLayouts,
  updateLayout,
} from './service.js';

// ---------------------------------------------------------------------------
// Layouts_Service tests — flexible-layouts spec, Task 4.
//
// Covers Correctness Properties 8-17 (fast-check, >=100 iterations) against an
// in-memory migrated SQLite DB (the migrate runner seeds the seven built-ins),
// plus examples: 2.4 (built-ins from rows), 2.5 (synthetic later-seeded
// built-in surfaces read-only), 3.7 (duplicate names), 4.3/8.5 (not-found),
// 10.2/10.3 (update does not render or touch the render cache).
// ---------------------------------------------------------------------------

const NUM_RUNS = 150;

let db: DbClient;
let cleanup: () => void;

beforeEach(() => {
  const created = createTestDb();
  db = created.db;
  cleanup = created.cleanup;
});

afterEach(() => {
  cleanup();
});

/** All seven base-preset keys as a fast-check arbitrary. */
const presetKeyArb: fc.Arbitrary<LayoutTemplateKey> = fc.constantFrom(...LAYOUT_TEMPLATE_KEYS);

/** A non-blank name of 1..100 chars. */
const nameArb: fc.Arbitrary<string> = fc
  .string({ minLength: 1, maxLength: 100 })
  .filter((s) => s.trim().length >= 1 && s.length <= 100);

/**
 * Builds a *valid, non-equal* Divider_Percentages for a preset so round-trip
 * assertions distinguish stored values from the equal-share default. Returns
 * the equal-share default on single-track axes (which cannot be made unequal).
 */
function validUnequalDividers(key: LayoutTemplateKey): DividerPercentages {
  const base = equalShareDividers(key);
  const skew = (sizes: number[]): number[] => {
    if (sizes.length < 2) return sizes;
    // Shift 5 points from the last track to the first, staying within [10, 90].
    const out = [...sizes];
    out[0] = out[0]! + 5;
    out[out.length - 1] = out[out.length - 1]! - 5;
    return out;
  };
  return { columnSizes: skew(base.columnSizes), rowSizes: skew(base.rowSizes) };
}

/**
 * Inserts a dashboard that references `layoutId`. The former `layoutTemplate`
 * column still exists at this task's point in the migration sequence (it is
 * dropped in Task 7), so a placeholder value is supplied for its NOT NULL.
 */
async function insertDashboard(layoutId: number, name = 'dash'): Promise<number> {
  const [row] = await db
    .insert(schema.dashboards)
    .values({
      name,
      orientation: 'portrait',
      layoutId,
    })
    .returning();
  return row!.id;
}

/** Returns the id of a seeded built-in by its key. */
async function builtinId(key: LayoutTemplateKey): Promise<number> {
  const row = await db.query.layouts.findFirst({ where: eq(schema.layouts.builtinKey, key) });
  return row!.id;
}

// ---------------------------------------------------------------------------
// Property 8: Created custom layouts are well-marked and round-trip.
// Validates: Requirements 1.4, 3.1
// ---------------------------------------------------------------------------

describe('createLayout — Property 8: custom layouts are well-marked and round-trip', () => {
  it('persists builtinKey=null, readOnly=0, and reads back name/base/dividers', async () => {
    await fc.assert(
      fc.asyncProperty(presetKeyArb, nameArb, async (key, name) => {
        const dp = validUnequalDividers(key);
        const created = await createLayout(db, {
          name,
          basePresetKey: key,
          dividerPercentages: dp,
        });

        expect(created.builtinKey).toBeNull();
        expect(created.readOnly).toBe(0);
        expect(created.id).toBeGreaterThan(0);

        const readBack = await getLayout(db, created.id);
        expect(readBack.name).toBe(name);
        expect(readBack.basePresetKey).toBe(key);
        expect(readBack.dividerPercentages).toEqual(dp);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 9: Invalid base preset is rejected and persists nothing.
// Validates: Requirements 1.6, 1.7, 3.2, 3.8
// ---------------------------------------------------------------------------

describe('createLayout/updateLayout — Property 9: invalid base preset rejected', () => {
  it('rejects a create with a non-preset base key and creates no row', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string().filter((s) => !(LAYOUT_TEMPLATE_KEYS as readonly string[]).includes(s)),
        async (bogus) => {
          const before = (await listLayouts(db)).length;
          await expect(
            createLayout(db, {
              name: 'x',
              basePresetKey: bogus,
              dividerPercentages: { columnSizes: [100], rowSizes: [100] },
            }),
          ).rejects.toBeInstanceOf(InvalidBasePresetError);
          const after = (await listLayouts(db)).length;
          expect(after).toBe(before);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects a base-preset-changing update and leaves the stored base key unchanged', async () => {
    const created = await createLayout(db, {
      name: 'x',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
    });

    // A different valid preset is still a base-preset change -> rejected.
    await expect(updateLayout(db, created.id, { basePresetKey: '2x2' })).rejects.toBeInstanceOf(
      InvalidBasePresetError,
    );

    const readBack = await getLayout(db, created.id);
    expect(readBack.basePresetKey).toBe('2x1');
  });
});

// ---------------------------------------------------------------------------
// Property 10: Invalid name rejected on create and update, state unchanged.
// Validates: Requirements 3.3, 4.4
// ---------------------------------------------------------------------------

describe('createLayout/updateLayout — Property 10: invalid name rejected', () => {
  const invalidNameArb = fc.oneof(
    fc.constant(''),
    // whitespace-only
    fc.stringMatching(/^[ \t\n]{1,5}$/),
    // > 100 chars
    fc.string({ minLength: 101, maxLength: 160 }).map((s) => s.padEnd(101, 'a')),
  );

  it('rejects a create with an invalid name and creates no row', async () => {
    await fc.assert(
      fc.asyncProperty(invalidNameArb, async (name) => {
        const before = (await listLayouts(db)).length;
        await expect(
          createLayout(db, {
            name,
            basePresetKey: '2x1',
            dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
          }),
        ).rejects.toBeInstanceOf(InvalidLayoutNameError);
        expect((await listLayouts(db)).length).toBe(before);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects an update with an invalid name and leaves the layout unchanged', async () => {
    const created = await createLayout(db, {
      name: 'valid name',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
    });

    await fc.assert(
      fc.asyncProperty(invalidNameArb, async (name) => {
        await expect(updateLayout(db, created.id, { name })).rejects.toBeInstanceOf(
          InvalidLayoutNameError,
        );
        expect((await getLayout(db, created.id)).name).toBe('valid name');
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 11: Axis-sum violations rejected, state unchanged.
// Validates: Requirements 3.4, 4.5, 10.5
// ---------------------------------------------------------------------------

describe('createLayout/updateLayout — Property 11: axis-sum violations rejected', () => {
  it('rejects a create whose axis does not sum to 100 and creates no row', async () => {
    await fc.assert(
      fc.asyncProperty(fc.double({ min: 11, max: 80, noNaN: true }), async (second) => {
        // columnSizes [60, second] only sums to 100 when second === 40.
        fc.pre(Math.abs(60 + second - 100) > 0.05);
        const before = (await listLayouts(db)).length;
        await expect(
          createLayout(db, {
            name: 'x',
            basePresetKey: '2x1',
            dividerPercentages: { columnSizes: [60, second], rowSizes: [100] },
          }),
        ).rejects.toBeInstanceOf(InvalidDividerPercentagesError);
        expect((await listLayouts(db)).length).toBe(before);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects an update whose axis does not sum to 100 and leaves dividers unchanged', async () => {
    const dp = { columnSizes: [60, 40], rowSizes: [100] };
    const created = await createLayout(db, {
      name: 'x',
      basePresetKey: '2x1',
      dividerPercentages: dp,
    });

    await expect(
      updateLayout(db, created.id, {
        dividerPercentages: { columnSizes: [70, 40], rowSizes: [100] },
      }),
    ).rejects.toBeInstanceOf(InvalidDividerPercentagesError);

    expect((await getLayout(db, created.id)).dividerPercentages).toEqual(dp);
  });
});

// ---------------------------------------------------------------------------
// Property 12: Sub-minimum tracks rejected, state unchanged.
// Validates: Requirements 3.5, 4.6, 10.5
// ---------------------------------------------------------------------------

describe('createLayout/updateLayout — Property 12: sub-minimum tracks rejected', () => {
  it('rejects a create with a track below 10% and creates no row', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: 0.1, max: MIN_TRACK_PERCENT - 0.01, noNaN: true }),
        async (subMin) => {
          const complement = 100 - subMin;
          const before = (await listLayouts(db)).length;
          await expect(
            createLayout(db, {
              name: 'x',
              basePresetKey: '2x1',
              dividerPercentages: { columnSizes: [subMin, complement], rowSizes: [100] },
            }),
          ).rejects.toBeInstanceOf(InvalidDividerPercentagesError);
          expect((await listLayouts(db)).length).toBe(before);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects an update with a track below 10% and leaves dividers unchanged', async () => {
    const dp = { columnSizes: [60, 40], rowSizes: [100] };
    const created = await createLayout(db, {
      name: 'x',
      basePresetKey: '2x1',
      dividerPercentages: dp,
    });

    await expect(
      updateLayout(db, created.id, {
        dividerPercentages: { columnSizes: [5, 95], rowSizes: [100] },
      }),
    ).rejects.toBeInstanceOf(InvalidDividerPercentagesError);

    expect((await getLayout(db, created.id)).dividerPercentages).toEqual(dp);
  });
});

// ---------------------------------------------------------------------------
// Property 13: Valid updates round-trip and preserve structure.
// Validates: Requirements 4.1, 4.2, 4.7
// ---------------------------------------------------------------------------

describe('updateLayout — Property 13: valid updates round-trip and preserve structure', () => {
  it('persists valid name/divider updates while retaining axis lengths', async () => {
    await fc.assert(
      fc.asyncProperty(presetKeyArb, nameArb, async (key, newName) => {
        const template = LAYOUT_TEMPLATES[key];
        const created = await createLayout(db, {
          name: 'original',
          basePresetKey: key,
          dividerPercentages: equalShareDividers(key),
        });

        const newDividers = validUnequalDividers(key);
        const updated = await updateLayout(db, created.id, {
          name: newName,
          dividerPercentages: newDividers,
        });

        expect(updated.name).toBe(newName);
        expect(updated.dividerPercentages).toEqual(newDividers);
        // Axis lengths still equal the base preset's columns/rows.
        expect(updated.dividerPercentages.columnSizes).toHaveLength(template.columns);
        expect(updated.dividerPercentages.rowSizes).toHaveLength(template.rows);

        const readBack = await getLayout(db, created.id);
        expect(readBack.name).toBe(newName);
        expect(readBack.dividerPercentages).toEqual(newDividers);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 14: Read-only layouts are immutable to update and delete.
// Validates: Requirements 2.6, 8.2
// ---------------------------------------------------------------------------

describe('updateLayout/deleteLayout — Property 14: read-only layouts are immutable', () => {
  it('rejects update and delete of every seeded built-in, leaving the row unchanged', async () => {
    await fc.assert(
      fc.asyncProperty(presetKeyArb, async (key) => {
        const id = await builtinId(key);
        const before = await getLayout(db, id);

        await expect(updateLayout(db, id, { name: 'renamed' })).rejects.toBeInstanceOf(
          LayoutReadOnlyError,
        );
        await expect(deleteLayout(db, id)).rejects.toBeInstanceOf(LayoutReadOnlyError);

        const after = await getLayout(db, id);
        expect(after).toEqual(before);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 15: List ordering — built-ins by key, then customs by id.
// Validates: Requirements 3.6
// ---------------------------------------------------------------------------

describe('listLayouts — Property 15: built-ins by key, then customs by ascending id', () => {
  it('orders seven built-ins by builtinKey first, then customs by ascending id', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ key: presetKeyArb, name: nameArb }), { minLength: 0, maxLength: 6 }),
        async (customs) => {
          // Fresh DB per property run.
          const created = createTestDb();
          const localDb = created.db;
          try {
            const createdIds: number[] = [];
            for (const c of customs) {
              const row = await createLayout(localDb, {
                name: c.name,
                basePresetKey: c.key,
                dividerPercentages: equalShareDividers(c.key),
              });
              createdIds.push(row.id);
            }

            const list = await listLayouts(localDb);

            const builtins = list.filter((l) => l.builtinKey !== null);
            const customRows = list.filter((l) => l.builtinKey === null);

            // All built-ins come before all customs.
            expect(list.slice(0, builtins.length).every((l) => l.builtinKey !== null)).toBe(true);

            // One built-in per base preset, sorted ascending by builtinKey.
            expect(builtins).toHaveLength(LAYOUT_TEMPLATE_KEYS.length);
            const keys = builtins.map((l) => l.builtinKey!);
            expect(keys).toEqual([...keys].sort());

            // Customs appear in ascending id order (= creation order).
            expect(customRows.map((l) => l.id)).toEqual(createdIds);
          } finally {
            created.cleanup();
          }
        },
      ),
      { numRuns: 50 },
    );
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Property 16: Reference lookup equals the set of referencing dashboards.
// Validates: Requirements 7.5, 8.4
// ---------------------------------------------------------------------------

describe('getLayoutReferences — Property 16: equals the referencing-dashboard set', () => {
  it('returns exactly the {id,name} of referencing dashboards, ascending by id, [] when none', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(nameArb, { minLength: 0, maxLength: 5 }), async (dashNames) => {
        const created = createTestDb();
        const localDb = created.db;
        try {
          const layout = await createLayout(localDb, {
            name: 'target',
            basePresetKey: '2x1',
            dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
          });
          const other = await createLayout(localDb, {
            name: 'other',
            basePresetKey: '2x1',
            dividerPercentages: { columnSizes: [70, 30], rowSizes: [100] },
          });

          const expected: { id: number; name: string }[] = [];
          for (const name of dashNames) {
            const [row] = await localDb
              .insert(schema.dashboards)
              .values({ name, orientation: 'portrait', layoutId: layout.id })
              .returning();
            expected.push({ id: row!.id, name });
          }
          // A dashboard pointing at a different layout must not appear.
          await localDb
            .insert(schema.dashboards)
            .values({ name: 'noise', orientation: 'portrait', layoutId: other.id })
            .returning();

          const refs = await getLayoutReferences(localDb, layout.id);
          expect(refs).toEqual([...expected].sort((a, b) => a.id - b.id));

          // The in-use delete error carries the same complete set.
          if (expected.length > 0) {
            try {
              await deleteLayout(localDb, layout.id);
              throw new Error('expected LayoutInUseError');
            } catch (err) {
              expect(err).toBeInstanceOf(LayoutInUseError);
              expect((err as LayoutInUseError).references).toEqual(refs);
            }
          }
        } finally {
          created.cleanup();
        }
      }),
      { numRuns: 50 },
    );
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Property 17: Deletion blocked while referenced, allowed when unused.
// Validates: Requirements 8.1, 8.3
// ---------------------------------------------------------------------------

describe('deleteLayout — Property 17: blocked while referenced, allowed when unused', () => {
  it('rejects deletion of a referenced custom layout and leaves it + references intact', async () => {
    const layout = await createLayout(db, {
      name: 'in use',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
    });
    const dashId = await insertDashboard(layout.id, 'referencer');

    await expect(deleteLayout(db, layout.id)).rejects.toBeInstanceOf(LayoutInUseError);

    // Layout still present, reference still present.
    await expect(getLayout(db, layout.id)).resolves.toMatchObject({ id: layout.id });
    const dash = await db.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, dashId),
    });
    expect(dash?.layoutId).toBe(layout.id);
  });

  it('removes exactly an unused custom layout, leaving other layouts intact', async () => {
    const target = await createLayout(db, {
      name: 'removable',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
    });
    const survivor = await createLayout(db, {
      name: 'survivor',
      basePresetKey: '2x2',
      dividerPercentages: equalShareDividers('2x2'),
    });

    const before = (await listLayouts(db)).length;
    await deleteLayout(db, target.id);

    await expect(getLayout(db, target.id)).rejects.toBeInstanceOf(LayoutNotFoundError);
    await expect(getLayout(db, survivor.id)).resolves.toMatchObject({ id: survivor.id });
    expect((await listLayouts(db)).length).toBe(before - 1);
  });
});

// ---------------------------------------------------------------------------
// Example: 2.4 — built-ins are returned from rows (not application code).
// Validates: Requirements 2.4, 1.5
// ---------------------------------------------------------------------------

describe('listLayouts — example 2.4: built-ins sourced from rows', () => {
  it('returns one built-in per seeded layouts row, each read-only with builtinKey=basePresetKey', async () => {
    const list = await listLayouts(db);
    const builtins = list.filter((l) => l.builtinKey !== null);

    expect(builtins).toHaveLength(LAYOUT_TEMPLATE_KEYS.length);
    for (const b of builtins) {
      expect(b.readOnly).toBe(1);
      expect(b.builtinKey).toBe(b.basePresetKey);
      expect((LAYOUT_TEMPLATE_KEYS as readonly string[]).includes(b.basePresetKey)).toBe(true);
    }

    // The set of built-in keys equals the seven preset keys (sourced from rows).
    const keys = builtins.map((b) => b.builtinKey!).sort();
    expect(keys).toEqual([...LAYOUT_TEMPLATE_KEYS].sort());
  });
});

// ---------------------------------------------------------------------------
// Example: 2.5 — a synthetic later-seeded built-in surfaces as read-only with
// no change to the service (listLayouts reads whatever rows exist).
// Validates: Requirements 2.5
// ---------------------------------------------------------------------------

describe('listLayouts — example 2.5: later-seeded built-in surfaces read-only', () => {
  it('surfaces a directly-inserted built-in row as read-only without service changes', async () => {
    // Simulate a future migration seeding another built-in row directly.
    const [row] = await db
      .insert(schema.layouts)
      .values({
        name: 'Future Preset',
        builtinKey: 'single',
        readOnly: 1,
        basePresetKey: 'single',
        dividerPercentages: JSON.stringify({ columnSizes: [100], rowSizes: [100] }),
      })
      .returning();

    const list = await listLayouts(db);
    const found = list.find((l) => l.id === row!.id);
    expect(found).toBeDefined();
    expect(found!.readOnly).toBe(1);
    expect(found!.builtinKey).toBe('single');

    // And it is immutable through the service, unchanged.
    await expect(updateLayout(db, row!.id, { name: 'x' })).rejects.toBeInstanceOf(
      LayoutReadOnlyError,
    );
    await expect(deleteLayout(db, row!.id)).rejects.toBeInstanceOf(LayoutReadOnlyError);
  });
});

// ---------------------------------------------------------------------------
// Example: 3.7 — duplicate names are allowed.
// Validates: Requirements 3.7
// ---------------------------------------------------------------------------

describe('createLayout — example 3.7: duplicate names allowed', () => {
  it('allows two custom layouts with identical names', async () => {
    const a = await createLayout(db, {
      name: 'Same Name',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
    });
    const b = await createLayout(db, {
      name: 'Same Name',
      basePresetKey: '2x2',
      dividerPercentages: equalShareDividers('2x2'),
    });

    expect(a.id).not.toBe(b.id);
    expect(a.name).toBe('Same Name');
    expect(b.name).toBe('Same Name');
  });
});

// ---------------------------------------------------------------------------
// Example: 4.3 / 8.5 — not-found on update and delete.
// Validates: Requirements 4.3, 8.5
// ---------------------------------------------------------------------------

describe('updateLayout/deleteLayout/getLayout — example 4.3/8.5: not-found', () => {
  it('throws LayoutNotFoundError for a missing id', async () => {
    await expect(getLayout(db, 99999)).rejects.toBeInstanceOf(LayoutNotFoundError);
    await expect(updateLayout(db, 99999, { name: 'x' })).rejects.toBeInstanceOf(
      LayoutNotFoundError,
    );
    await expect(deleteLayout(db, 99999)).rejects.toBeInstanceOf(LayoutNotFoundError);
  });
});

// ---------------------------------------------------------------------------
// Example: 10.2 / 10.3 — a divider update does not render or touch the cache.
// Validates: Requirements 10.2, 10.3
// ---------------------------------------------------------------------------

describe('updateLayout — example 10.2/10.3: no render, no cache invalidation', () => {
  it("leaves every referencing dashboard's cached image in place on a divider update", async () => {
    // Build a layout referenced by a dashboard, give that dashboard a device +
    // a cached render, then update the layout's dividers and assert the cache
    // row is untouched (no invalidation, no re-render at edit time).
    const layout = await createLayout(db, {
      name: 'shared',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
    });
    const dashId = await insertDashboard(layout.id, 'cached dashboard');

    const [device] = await db
      .insert(schema.devices)
      .values({
        name: 'dev',
        deviceTokenHash: 'hash-10-2',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
      })
      .returning();

    const cachedImage = Buffer.from([1, 2, 3, 4]);
    await db.insert(schema.renderCache).values({
      dashboardId: dashId,
      deviceId: device!.id,
      imageData: cachedImage,
      dataHash: 'hash-abc',
      generatedAt: '2025-01-01T00:00:00.000Z',
    });

    await updateLayout(db, layout.id, {
      dividerPercentages: { columnSizes: [70, 30], rowSizes: [100] },
    });

    // The cached image row is still present and byte-identical.
    const cache = await db.query.renderCache.findFirst({
      where: eq(schema.renderCache.dashboardId, dashId),
    });
    expect(cache).toBeDefined();
    expect(cache!.dataHash).toBe('hash-abc');
    expect(Buffer.compare(cache!.imageData, cachedImage)).toBe(0);

    // The dividers were persisted (so the *next* render picks them up).
    expect((await getLayout(db, layout.id)).dividerPercentages).toEqual({
      columnSizes: [70, 30],
      rowSizes: [100],
    });
  });
});

// ---------------------------------------------------------------------------
// dashboard-thumbnail-invalidation, task 5.2: updateLayout wiring site.
// ---------------------------------------------------------------------------
describe('updateLayout flags dashboard thumbnails stale', () => {
  async function arrange() {
    const created = createTestDb();
    const { db: tdb, sqlite } = created;
    const layout = await createLayout(tdb, {
      name: 'Shared',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [50, 50], rowSizes: [100] },
    });
    const single = await tdb.query.layouts.findFirst({
      where: eq(schema.layouts.builtinKey, 'single'),
    });
    const mk = async (name: string, layoutId: number) => {
      const [d] = await tdb
        .insert(schema.dashboards)
        .values({ name, orientation: 'landscape', layoutId })
        .returning();
      await tdb
        .insert(schema.dashboardPreviews)
        .values({ dashboardId: d!.id, imageData: Buffer.from([1]), generatedAt: 'x' });
      return d!.id;
    };
    const users = [await mk('A', layout.id), await mk('B', layout.id)];
    const unrelated = await mk('C', single!.id);
    const staleIds = () =>
      (
        sqlite
          .prepare('SELECT dashboard_id AS id FROM dashboard_previews WHERE stale = 1')
          .all() as { id: number }[]
      )
        .map((r) => r.id)
        .sort((a, b) => a - b);
    return { ...created, layout, users, unrelated, staleIds, db: tdb };
  }

  it('a divider edit flags every using dashboard and nothing else', async () => {
    const t = await arrange();
    try {
      await updateLayout(t.db, t.layout.id, {
        dividerPercentages: { columnSizes: [30, 70], rowSizes: [100] },
      });
      expect(t.staleIds()).toEqual(t.users);
      expect(t.staleIds()).not.toContain(t.unrelated);
    } finally {
      t.cleanup();
    }
  });

  it('name-only and no-op divider edits flag nothing', async () => {
    const t = await arrange();
    try {
      await updateLayout(t.db, t.layout.id, { name: 'Renamed' });
      await updateLayout(t.db, t.layout.id, {
        dividerPercentages: { columnSizes: [50, 50], rowSizes: [100] },
      });
      expect(t.staleIds()).toEqual([]);
    } finally {
      t.cleanup();
    }
  });
});
