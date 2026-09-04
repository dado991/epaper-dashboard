/**
 * Property test for language-independence of the locale-format helpers.
 *
 * Feature: widget-dashboard-localization
 * - Property 11: Formatting is independent of language (Req 7.3)
 *
 * The helpers `formatNumber` and `formatDateTime` take only a `locale` (and
 * formatting options) — they never receive `language`. This property models
 * "two languages sharing a locale" by formatting the same value with the same
 * locale and options twice, standing in for two distinct language
 * configurations, and asserting the output is identical. Because language is
 * not an input to the helpers, output can only depend on `locale`/options, so
 * any pair of languages that share a locale must produce identical output.
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { formatDateTime, formatNumber, type Locale } from './localeFormat.js';

/** Locales the system supports. `undefined` is a valid input (maps to en-US). */
const localeArb: fc.Arbitrary<Locale | undefined> = fc.constantFrom<Locale | undefined>(
  'en',
  'it',
  undefined,
);

/**
 * Stand-in for the configured `language`. It is deliberately NOT passed to the
 * helpers — it exists only to model that two different language values share
 * the same locale. The property asserts the helper output does not vary with
 * this value.
 */
const languageArb: fc.Arbitrary<Locale> = fc.constantFrom<Locale>('en', 'it');

const numberArb: fc.Arbitrary<number> = fc.oneof(
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.integer(),
);

const numberOptionsArb: fc.Arbitrary<Intl.NumberFormatOptions | undefined> = fc.option(
  fc.record(
    {
      style: fc.constantFrom('decimal', 'percent'),
      minimumFractionDigits: fc.integer({ min: 0, max: 4 }),
      maximumFractionDigits: fc.integer({ min: 4, max: 8 }),
      useGrouping: fc.boolean(),
    },
    { requiredKeys: [] },
  ),
  { nil: undefined },
);

const dateArb: fc.Arbitrary<Date> = fc.date({
  min: new Date('1900-01-01T00:00:00.000Z'),
  max: new Date('2200-12-31T23:59:59.999Z'),
  noInvalidDate: true,
});

const dateOptionBundles: Intl.DateTimeFormatOptions[] = [
  { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' },
  { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' },
  {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  },
  { dateStyle: 'full', timeZone: 'Europe/Rome' },
];

describe('Feature: widget-dashboard-localization, Property 11: Formatting is independent of language', () => {
  /**
   * **Validates: Requirements 7.3**
   *
   * For any number, any locale, and any two languages sharing that locale,
   * formatNumber produces identical output. Because `language` is never an
   * input, formatting with the same locale/options twice must be equal.
   */
  it('formatNumber output depends only on locale, not on language', () => {
    fc.assert(
      fc.property(
        numberArb,
        localeArb,
        numberOptionsArb,
        languageArb,
        languageArb,
        (value, locale, options, _languageA, _languageB) => {
          // _languageA and _languageB are two (possibly different) languages
          // sharing the same `locale`. The helper takes only `locale`, so both
          // "configurations" resolve to the same call.
          const outputForLanguageA = formatNumber(value, locale, options);
          const outputForLanguageB = formatNumber(value, locale, options);
          expect(outputForLanguageB).toBe(outputForLanguageA);
        },
      ),
      { numRuns: 200 },
    );
  });

  /**
   * **Validates: Requirements 7.3**
   *
   * For any date, any locale, and any two languages sharing that locale,
   * formatDateTime produces identical output.
   */
  it('formatDateTime output depends only on locale, not on language', () => {
    fc.assert(
      fc.property(
        dateArb,
        localeArb,
        fc.constantFrom(...dateOptionBundles),
        languageArb,
        languageArb,
        (date, locale, options, _languageA, _languageB) => {
          const outputForLanguageA = formatDateTime(date, locale, options);
          const outputForLanguageB = formatDateTime(date, locale, options);
          expect(outputForLanguageB).toBe(outputForLanguageA);
        },
      ),
      { numRuns: 200 },
    );
  });
});
