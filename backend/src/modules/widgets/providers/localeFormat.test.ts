/**
 * Property tests for the locale-format helpers.
 *
 * Feature: widget-dashboard-localization
 * - Property 9: Date and time formatting matches the configured locale (Req 7.1)
 *
 * The property is model-based: for any Date and any locale in {en, it}, the
 * helper's output must equal the reference Intl.DateTimeFormat output for the
 * same BCP 47 tag and the same options.
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { bcp47, formatDateTime, type Locale } from './localeFormat.js';

/** Locales the system supports. */
const LOCALES: Locale[] = ['en', 'it'];

/**
 * A representative set of DateTimeFormat option bundles covering date-only,
 * time-only, and combined date/time rendering. A fixed timeZone keeps the
 * comparison deterministic across host environments.
 */
const OPTION_BUNDLES: Intl.DateTimeFormatOptions[] = [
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

describe('Feature: widget-dashboard-localization, Property 9: Date and time formatting matches the configured locale', () => {
  /**
   * **Validates: Requirements 7.1**
   *
   * For any Date and any locale in {en, it}, formatDateTime equals the
   * reference Intl.DateTimeFormat output with the same options.
   */
  it('formatDateTime output equals the Intl.DateTimeFormat reference for the locale', () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date('1900-01-01T00:00:00.000Z'),
          max: new Date('2200-12-31T23:59:59.999Z'),
          noInvalidDate: true,
        }),
        fc.constantFrom(...LOCALES),
        fc.constantFrom(...OPTION_BUNDLES),
        (date, locale, options) => {
          const reference = new Intl.DateTimeFormat(bcp47(locale), options).format(date);
          expect(formatDateTime(date, locale, options)).toBe(reference);
        },
      ),
      { numRuns: 200 },
    );
  });

  /**
   * **Validates: Requirements 7.1**
   *
   * The `undefined` locale is a valid input to the helper (bcp47 maps it to
   * en-US); it must also match the reference for the resolved tag.
   */
  it('formatDateTime with an undefined locale matches the en-US reference', () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date('1900-01-01T00:00:00.000Z'),
          max: new Date('2200-12-31T23:59:59.999Z'),
          noInvalidDate: true,
        }),
        fc.constantFrom(...OPTION_BUNDLES),
        (date, options) => {
          const reference = new Intl.DateTimeFormat(bcp47(undefined), options).format(date);
          expect(formatDateTime(date, undefined, options)).toBe(reference);
        },
      ),
      { numRuns: 200 },
    );
  });
});
