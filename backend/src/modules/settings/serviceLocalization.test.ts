import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { DbClient } from '../../db/client.js';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import {
  getSettings,
  updateSettings,
  type Language,
  type Locale,
  type UnitSystem,
} from './service.js';

/**
 * DB-backed property tests for the settings service localization surface
 * (Feature: widget-dashboard-localization).
 *
 * Each property migrates one fresh in-memory/temp SQLite DB via `testHelpers`
 * and, on every iteration, resets the single `settings` row to a known seeded
 * state before exercising the service. The single-row table must contain a
 * row before `updateSettings` can patch it (`updateSettings` throws if the row
 * is absent), so every iteration begins from a freshly seeded row. Seeding
 * mirrors the first-run setup insert path. Re-seeding per iteration (rather
 * than migrating a brand-new database file each time) keeps ≥100 iterations
 * fast while still giving each iteration an isolated, deterministic starting
 * state.
 */

const languageArb: fc.Arbitrary<Language> = fc.constantFrom<Language>('en', 'it');
const localeArb: fc.Arbitrary<Locale> = fc.constantFrom<Locale>('en', 'it');
const unitSystemArb: fc.Arbitrary<UnitSystem> = fc.constantFrom<UnitSystem>(
  'metric',
  'imperial',
);
const timezoneArb: fc.Arbitrary<string> = fc.constantFrom(
  'UTC',
  'Europe/Rome',
  'America/New_York',
  'Asia/Tokyo',
);

const NUM_RUNS = 100;
// Generous per-test timeout: ≥100 iterations of real DB reads/writes.
const TEST_TIMEOUT_MS = 60_000;

/**
 * Resets the single settings row (id = 1) to the given field values, using the
 * same insert path the first-run setup uses. Deletes any existing row first so
 * each iteration starts from a clean, deterministic seed. `adminUsername` /
 * `adminPasswordHash` are placeholders — they are irrelevant to the settings
 * projection under test.
 */
async function seedSettings(
  db: DbClient,
  values: { timezone: string; unitSystem: UnitSystem; language: Language; locale: Locale },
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
  });
}

describe('settings service localization (DB-backed properties)', () => {
  // Feature: widget-dashboard-localization, Property 1: Settings update/read round-trip
  it(
    'Property 1: Settings update/read round-trip',
    async () => {
      const { db, cleanup } = createTestDb();
      try {
        await fc.assert(
          fc.asyncProperty(
            languageArb,
            localeArb,
            timezoneArb,
            unitSystemArb,
            async (language, locale, timezone, unitSystem) => {
              // Seed a row so the single-row table has something to update.
              await seedSettings(db, {
                timezone,
                unitSystem,
                language: 'en',
                locale: 'en',
              });

              await updateSettings(db, { language, locale });
              const view = await getSettings(db);

              expect(view).not.toBeNull();
              expect(view?.language).toBe(language);
              expect(view?.locale).toBe(locale);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );

  // Feature: widget-dashboard-localization, Property 2: Language and locale are independent
  it(
    'Property 2: Language and locale are independent',
    async () => {
      const { db, cleanup } = createTestDb();
      try {
        await fc.assert(
          fc.asyncProperty(
            languageArb,
            localeArb,
            languageArb,
            localeArb,
            async (initialLanguage, initialLocale, newLanguage, newLocale) => {
              await seedSettings(db, {
                timezone: 'UTC',
                unitSystem: 'metric',
                language: initialLanguage,
                locale: initialLocale,
              });

              // Persisting the pair stores each value exactly.
              await updateSettings(db, { language: newLanguage, locale: newLocale });
              const both = await getSettings(db);
              expect(both?.language).toBe(newLanguage);
              expect(both?.locale).toBe(newLocale);

              // Updating only language leaves locale unchanged.
              const flippedLanguage: Language = newLanguage === 'en' ? 'it' : 'en';
              await updateSettings(db, { language: flippedLanguage });
              const afterLanguageOnly = await getSettings(db);
              expect(afterLanguageOnly?.language).toBe(flippedLanguage);
              expect(afterLanguageOnly?.locale).toBe(newLocale);

              // Updating only locale leaves language unchanged.
              const flippedLocale: Locale = newLocale === 'en' ? 'it' : 'en';
              await updateSettings(db, { locale: flippedLocale });
              const afterLocaleOnly = await getSettings(db);
              expect(afterLocaleOnly?.locale).toBe(flippedLocale);
              expect(afterLocaleOnly?.language).toBe(flippedLanguage);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );

  // Feature: widget-dashboard-localization, Property 4: Partial update leaves omitted fields unchanged
  it(
    'Property 4: Partial update leaves omitted fields unchanged',
    async () => {
      const { db, cleanup } = createTestDb();
      try {
        await fc.assert(
          fc.asyncProperty(
            // Prior state.
            languageArb,
            localeArb,
            timezoneArb,
            unitSystemArb,
            // A partial update that omits language/locale but may set timezone/unitSystem.
            fc.record(
              {
                timezone: timezoneArb,
                unitSystem: unitSystemArb,
              },
              { requiredKeys: [] },
            ),
            async (priorLanguage, priorLocale, priorTimezone, priorUnitSystem, update) => {
              await seedSettings(db, {
                timezone: priorTimezone,
                unitSystem: priorUnitSystem,
                language: priorLanguage,
                locale: priorLocale,
              });

              // Update omits `language` and `locale` entirely.
              await updateSettings(db, update);
              const view = await getSettings(db);

              expect(view).not.toBeNull();
              // Omitted fields retain their prior values.
              expect(view?.language).toBe(priorLanguage);
              expect(view?.locale).toBe(priorLocale);
              // Present fields update to the submitted value; omitted stay prior.
              expect(view?.timezone).toBe(update.timezone ?? priorTimezone);
              expect(view?.unitSystem).toBe(update.unitSystem ?? priorUnitSystem);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
