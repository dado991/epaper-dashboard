// ---------------------------------------------------------------------------
// Retention settings routes (Feature: event-tracing)
//
// Route-level tests for the `eventRetentionHours` behavior on GET/PATCH
// /api/settings. Follows the harness pattern from routes.test.ts: register only
// `registerSettingsRoutes` on a bare Fastify instance and seed the single
// settings row directly via Drizzle. GET/PATCH /api/settings never touch the
// session, so no cookie/session plugin is needed.
//
// Covered behavior:
//   1. The stored retention value defaults to 72 when a row is seeded without
//      it (DB default). (Requirement 7.4)
//   2. Property 10 (reuse) at the route level: an out-of-set retention value is
//      rejected with 400 and leaves the stored value unchanged; an in-set value
//      is accepted (200) and persisted. (Requirement 7.3)
//   3. Saving a shorter retention window triggers an immediate prune of
//      now-stale events while in-window events remain. (Requirement 8.1)
// ---------------------------------------------------------------------------
import type { FastifyInstance } from 'fastify';
import fc from 'fast-check';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { RETENTION_HOURS_OPTIONS } from '../events/retention.js';
import { registerSettingsRoutes } from './routes.js';
import type { Language, Locale, UnitSystem } from './service.js';

const HOUR_MS = 3_600_000;

/**
 * Seeds the single settings row (id = 1), clearing any existing row first so
 * each caller starts from a deterministic state. `eventRetentionHours` is
 * optional: when omitted the DB default (72) applies, which is exactly what the
 * default-value test relies on.
 */
async function seedSettingsRow(
  db: DbClient,
  values: {
    timezone: string;
    unitSystem: UnitSystem;
    language: Language;
    locale: Locale;
    eventRetentionHours?: number;
  },
): Promise<void> {
  await db.delete(schema.settings);
  await db.insert(schema.settings).values({
    id: 1,
    adminUsername: 'admin',
    adminPasswordHash: 'seed-hash',
    timezone: values.timezone,
    unitSystem: values.unitSystem,
    language: values.language,
    locale: values.locale,
    ...(values.eventRetentionHours !== undefined
      ? { eventRetentionHours: values.eventRetentionHours }
      : {}),
  });
}

/**
 * Builds a bare Fastify instance with only the settings routes registered and
 * a freshly migrated temp SQLite DB. Callers must `await app.close()` and call
 * `cleanup()` when finished.
 */
function setupSettingsApp(): { app: FastifyInstance; db: DbClient; cleanup: () => void } {
  const { db, cleanup } = createTestDb();
  const app = Fastify() as unknown as FastifyInstance;
  registerSettingsRoutes(app, db);
  return { app, db, cleanup };
}

/** Awaits the fire-and-forget immediate prune scheduled during the PATCH. */
async function flushMicroAndMacrotasks(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 10));
}

describe('event-tracing: settings retention default value', () => {
  let app: FastifyInstance | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    cleanup?.();
    cleanup = undefined;
  });

  it('GET /api/settings returns eventRetentionHours === 72 when the row is seeded without it (Requirement 7.4)', async () => {
    const created = setupSettingsApp();
    app = created.app;
    cleanup = created.cleanup;

    // Seed WITHOUT eventRetentionHours so the DB default (72) applies.
    await seedSettingsRow(created.db, {
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });

    const response = await created.app.inject({ method: 'GET', url: '/api/settings' });

    expect(response.statusCode).toBe(200);
    expect(response.json().eventRetentionHours).toBe(72);
  });
});

describe('Feature: event-tracing, Property 10: out-of-set retention is rejected without mutation; in-set is persisted (route level)', () => {
  // **Validates: Requirements 7.3**
  //
  // Property 10 reused at the route level: for any submitted retention value,
  // PATCH /api/settings accepts it only if it is a member of the fixed set
  // {12, 24, 72, 168}. An out-of-set value (or a non-number) yields 400 and the
  // stored value is unchanged (a follow-up GET shows the prior value). An in-set
  // value yields 200 and is persisted.
  const NUM_RUNS = 100;
  const TEST_TIMEOUT_MS = 60_000;

  const validRetentionArb: fc.Arbitrary<number> = fc.constantFrom(
    ...(RETENTION_HOURS_OPTIONS as readonly number[]),
  );
  const priorRetentionArb: fc.Arbitrary<number> = validRetentionArb;

  // Numbers guaranteed not to be in the allowed set.
  const outOfSetNumberArb: fc.Arbitrary<number> = fc
    .double({ noNaN: true })
    .filter((n) => !(RETENTION_HOURS_OPTIONS as readonly number[]).includes(n));

  // Non-number JSON values that must also be rejected as invalid.
  const nonNumberArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.string(),
    fc.boolean(),
    fc.constant(null),
    fc.array(fc.integer()),
    fc.record({ foo: fc.integer() }),
  );

  const invalidValueArb: fc.Arbitrary<unknown> = fc.oneof(outOfSetNumberArb, nonNumberArb);

  it(
    'rejects an out-of-set (or non-number) retention with 400 and leaves the stored value unchanged',
    async () => {
      const { app, db, cleanup } = setupSettingsApp();
      try {
        await app.ready();
        await fc.assert(
          fc.asyncProperty(
            priorRetentionArb,
            invalidValueArb,
            async (priorRetention, invalidValue) => {
              await seedSettingsRow(db, {
                timezone: 'UTC',
                unitSystem: 'metric',
                language: 'en',
                locale: 'en',
                eventRetentionHours: priorRetention,
              });

              const patch = await app.inject({
                method: 'PATCH',
                url: '/api/settings',
                payload: { eventRetentionHours: invalidValue },
              });

              // Requirement 7.3: invalid value -> HTTP 400 with { error }.
              expect(patch.statusCode).toBe(400);
              expect(patch.json()).toHaveProperty('error');

              // The stored retention is unchanged (no mutation occurred).
              const get = await app.inject({ method: 'GET', url: '/api/settings' });
              expect(get.statusCode).toBe(200);
              expect(get.json().eventRetentionHours).toBe(priorRetention);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        await app.close();
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'accepts every in-set retention value with 200 and persists it',
    async () => {
      const { app, db, cleanup } = setupSettingsApp();
      try {
        await app.ready();
        await fc.assert(
          fc.asyncProperty(priorRetentionArb, validRetentionArb, async (prior, next) => {
            await seedSettingsRow(db, {
              timezone: 'UTC',
              unitSystem: 'metric',
              language: 'en',
              locale: 'en',
              eventRetentionHours: prior,
            });

            const patch = await app.inject({
              method: 'PATCH',
              url: '/api/settings',
              payload: { eventRetentionHours: next },
            });

            expect(patch.statusCode).toBe(200);
            expect(patch.json().eventRetentionHours).toBe(next);

            const get = await app.inject({ method: 'GET', url: '/api/settings' });
            expect(get.statusCode).toBe(200);
            expect(get.json().eventRetentionHours).toBe(next);
          }),
          { numRuns: NUM_RUNS },
        );
      } finally {
        await app.close();
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe('event-tracing: saving a shorter retention window triggers an immediate prune (Requirement 8.1)', () => {
  let app: FastifyInstance | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    cleanup?.();
    cleanup = undefined;
  });

  it('deletes events older than the new (shorter) window and keeps in-window events', async () => {
    const created = setupSettingsApp();
    app = created.app;
    cleanup = created.cleanup;
    const { db } = created;

    // Start with a large retention window (168h / 7d) so nothing is stale yet.
    await seedSettingsRow(db, {
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
      eventRetentionHours: 168,
    });

    const now = Date.now();
    const iso = (offsetMs: number): string => new Date(now - offsetMs).toISOString();

    // Insert events with explicit createdAt spanning both sides of the future
    // 24h cutoff: two stale (older than 24h) and two in-window (newer than 24h).
    await db.insert(schema.events).values([
      { eventType: 'settings-updated', createdAt: iso(48 * HOUR_MS), description: 'stale-48h' },
      { eventType: 'settings-updated', createdAt: iso(30 * HOUR_MS), description: 'stale-30h' },
      { eventType: 'settings-updated', createdAt: iso(1 * HOUR_MS), description: 'fresh-1h' },
      { eventType: 'settings-updated', createdAt: iso(0), description: 'fresh-now' },
    ]);

    // Sanity: all four exist before the retention change.
    const before = await db.select().from(schema.events);
    expect(before).toHaveLength(4);

    // Shorten the window to 24h -> triggers the fire-and-forget immediate prune.
    const patch = await created.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { eventRetentionHours: 24 },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().eventRetentionHours).toBe(24);

    // Let the fire-and-forget prune complete.
    await flushMicroAndMacrotasks();

    // Restrict the assertion to the events we seeded. The PATCH route also
    // records its own fresh `settings-updated` event (task 5.4, fire-and-forget)
    // whose createdAt is "now", so it legitimately survives the prune; we ignore
    // it here and check only that our seeded stale events were removed and our
    // seeded in-window events were kept.
    const seededDescriptions = new Set(['stale-48h', 'stale-30h', 'fresh-1h', 'fresh-now']);
    const after = await db.select().from(schema.events);
    const remaining = after
      .map((e) => e.description)
      .filter((d) => seededDescriptions.has(d))
      .sort();

    // Stale events (older than 24h) are pruned; in-window events remain.
    expect(remaining).toEqual(['fresh-1h', 'fresh-now']);
  });
});
