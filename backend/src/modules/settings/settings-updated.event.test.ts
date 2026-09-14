// ---------------------------------------------------------------------------
// Settings-updated event capture (Feature: event-tracing)
//
// Property test for Property 16: a successful settings update through the admin
// settings API records exactly one `settings-updated` event whose description
// summarizes which setting keys changed and contains no secret value and no
// admin credential value.
//
// Uses the isolated route harness (bare Fastify + registerSettingsRoutes +
// createTestDb), like retention.routes.test.ts. A settings row is seeded first.
// recordEvent is fire-and-forget, so we flush micro- and macro-tasks before
// querying schema.events.
// ---------------------------------------------------------------------------
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import fc from 'fast-check';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { RETENTION_HOURS_OPTIONS } from '../events/retention.js';
import { registerSettingsRoutes } from './routes.js';
import type { Language, Locale, UnitSystem } from './service.js';

// A distinctive admin password hash sentinel we can search for in descriptions.
const SEED_ADMIN_PASSWORD_HASH = 'seed-hash-CREDENTIAL-SENTINEL-9f3a1b';

/**
 * Seeds the single settings row (id = 1), clearing any existing row first so
 * each iteration starts from a deterministic state.
 */
async function seedSettingsRow(
  db: DbClient,
  values: {
    timezone: string;
    unitSystem: UnitSystem;
    language: Language;
    locale: Locale;
    eventRetentionHours: number;
  },
): Promise<void> {
  await db.delete(schema.settings);
  await db.insert(schema.settings).values({
    id: 1,
    adminUsername: 'admin',
    adminPasswordHash: SEED_ADMIN_PASSWORD_HASH,
    timezone: values.timezone,
    unitSystem: values.unitSystem,
    language: values.language,
    locale: values.locale,
    eventRetentionHours: values.eventRetentionHours,
  });
}

function setupSettingsApp(): { app: FastifyInstance; db: DbClient; cleanup: () => void } {
  const { db, cleanup } = createTestDb();
  const app = Fastify() as unknown as FastifyInstance;
  registerSettingsRoutes(app, db);
  return { app, db, cleanup };
}

/** Awaits the fire-and-forget recordEvent scheduled during the PATCH. */
async function flushMicroAndMacrotasks(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 10));
}

describe('Feature: event-tracing, Property 16: successful settings update records exactly one settings-updated event summarizing changed keys, with no secret or credential value', () => {
  // **Validates: Requirements 13.1, 13.2, 13.3**
  //
  // For any successful settings update through PATCH /api/settings, exactly one
  // `settings-updated` event is recorded. Its description starts with
  // "Settings updated: ", mentions exactly the changed field names (each
  // submitted key appears; unsubmitted keys do not), and contains no submitted
  // value (distinctive timezone token, unitSystem value) and no admin
  // credential value (the seeded password hash).
  const NUM_RUNS = 120;
  const TEST_TIMEOUT_MS = 60_000;

  // All settable keys handled by the route (NOT credentials).
  const ALL_KEYS = ['timezone', 'unitSystem', 'language', 'locale', 'eventRetentionHours'] as const;
  type SettableKey = (typeof ALL_KEYS)[number];

  // A distinctive, unlikely token used as the timezone value so we can assert
  // its ABSENCE from the description robustly (it must never leak as a value).
  const timezoneValueArb: fc.Arbitrary<string> = fc
    .array(fc.integer({ min: 0, max: 255 }), { minLength: 6, maxLength: 12 })
    .map((bytes) => bytes.map((b) => b.toString(16).padStart(2, '0')).join(''))
    .map((s) => `ZZ_TZVALUE_${s}_XQ`);

  const unitSystemArb: fc.Arbitrary<UnitSystem> = fc.constantFrom('metric', 'imperial');
  const languageArb: fc.Arbitrary<Language> = fc.constantFrom('en', 'it');
  const localeArb: fc.Arbitrary<Locale> = fc.constantFrom('en', 'it');
  const retentionArb: fc.Arbitrary<number> = fc.constantFrom(
    ...(RETENTION_HOURS_OPTIONS as readonly number[]),
  );

  // A non-empty subset of the settable keys.
  const keySubsetArb: fc.Arbitrary<SettableKey[]> = fc
    .subarray(ALL_KEYS as unknown as SettableKey[], { minLength: 1 })
    .map((keys) => [...keys]);

  it(
    'records one settings-updated event whose description names exactly the changed keys and leaks no value or credential',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          keySubsetArb,
          timezoneValueArb,
          unitSystemArb,
          languageArb,
          localeArb,
          retentionArb,
          async (keys, tzValue, unitSystem, language, locale, retention) => {
            // Fresh app + DB per iteration so a prior iteration's fire-and-forget
            // recordEvent can never race the next iteration's setup, and the
            // event count reflects exactly this one PATCH.
            const { app, db, cleanup } = setupSettingsApp();
            try {
              await app.ready();

              // Seed a fresh row. Its stored values differ from the patch where
              // possible so the update is meaningful, but correctness here does
              // not depend on that — we assert on the description contents.
              await seedSettingsRow(db, {
                timezone: 'UTC',
                unitSystem: 'metric',
                language: 'en',
                locale: 'en',
                eventRetentionHours: 72,
              });

              // Build the patch from the chosen key subset.
              const valueByKey: Record<SettableKey, unknown> = {
                timezone: tzValue,
                unitSystem,
                language,
                locale,
                eventRetentionHours: retention,
              };
              const payload: Record<string, unknown> = {};
              for (const key of keys) {
                payload[key] = valueByKey[key];
              }

              const patch = await app.inject({
                method: 'PATCH',
                url: '/api/settings',
                payload,
              });
              expect(patch.statusCode).toBe(200);

              // recordEvent is fire-and-forget; let it complete.
              await flushMicroAndMacrotasks();

              const events = await db
                .select()
                .from(schema.events)
                .where(eq(schema.events.eventType, 'settings-updated'));

              // Exactly one settings-updated event (Requirement 13.1).
              expect(events).toHaveLength(1);
              const description = events[0]!.description;

              // Description is a high-level summary of changed keys (Req 13.2).
              expect(description.startsWith('Settings updated: ')).toBe(true);

              // Each submitted key name appears; unsubmitted keys do not.
              const submitted = new Set<SettableKey>(keys);
              for (const key of ALL_KEYS) {
                if (submitted.has(key)) {
                  expect(description).toContain(key);
                } else {
                  expect(description).not.toContain(key);
                }
              }

              // No submitted VALUE appears (Requirement 13.3): the distinctive
              // timezone token and the unitSystem value must be absent. Only
              // check a value when its key was actually submitted.
              if (submitted.has('timezone')) {
                expect(description).not.toContain(tzValue);
              }
              if (submitted.has('unitSystem')) {
                // 'metric'/'imperial' are not key names, so absence is meaningful.
                expect(description).not.toContain(unitSystem);
              }

              // No admin credential value appears (Requirement 13.3).
              expect(description).not.toContain(SEED_ADMIN_PASSWORD_HASH);
            } finally {
              await app.close();
              cleanup();
            }
          },
        ),
        { numRuns: NUM_RUNS },
      );
    },
    TEST_TIMEOUT_MS,
  );
});
