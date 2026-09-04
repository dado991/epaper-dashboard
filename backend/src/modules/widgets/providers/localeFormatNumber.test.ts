import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { bcp47, formatNumber, type Locale } from './localeFormat.js';

const localeArb: fc.Arbitrary<Locale> = fc.constantFrom<Locale>('en', 'it');

// Numbers that Intl.NumberFormat handles deterministically: exclude NaN and
// non-finite values so both the helper and the reference agree.
const numberArb: fc.Arbitrary<number> = fc.oneof(
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.integer(),
);

const optionsArb: fc.Arbitrary<Intl.NumberFormatOptions | undefined> = fc.option(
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

describe('Feature: widget-dashboard-localization, Property 10: Number formatting matches the configured locale', () => {
  // Validates: Requirements 7.2
  it('matches the reference Intl.NumberFormat output for the mapped locale', () => {
    fc.assert(
      fc.property(numberArb, localeArb, optionsArb, (value, locale, options) => {
        const expected = new Intl.NumberFormat(bcp47(locale), options).format(value);
        expect(formatNumber(value, locale, options)).toBe(expected);
      }),
      { numRuns: 200 },
    );
  });

  // Validates: Requirements 7.2
  it('treats an undefined locale as the en-US fallback, matching the reference', () => {
    fc.assert(
      fc.property(numberArb, optionsArb, (value, options) => {
        const expected = new Intl.NumberFormat('en-US', options).format(value);
        expect(formatNumber(value, undefined, options)).toBe(expected);
      }),
      { numRuns: 200 },
    );
  });
});
