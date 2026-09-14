import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import {
  RETENTION_HOURS_OPTIONS,
  isValidRetention,
  type RetentionHours,
} from './retention.js';

// The fixed selectable set as a plain array for membership checks.
const options: readonly number[] = RETENTION_HOURS_OPTIONS;

describe(
  'Feature: event-tracing, Property 10: For any submitted retention value, the ' +
    'system accepts it only if it is a member of the fixed selectable set (each ' +
    'within 12h–7d inclusive); any value outside the set is rejected.',
  () => {
    // Validates: Requirements 7.1, 7.2, 7.3

    it('has every selectable option within the 12h–7d (12..168) inclusive bound and accepted', () => {
      for (const hours of RETENTION_HOURS_OPTIONS) {
        expect(hours).toBeGreaterThanOrEqual(12);
        expect(hours).toBeLessThanOrEqual(168);
        expect(isValidRetention(hours)).toBe(true);
      }
    });

    it('accepts exactly the members of the fixed set (in-set → true)', () => {
      const memberArb: fc.Arbitrary<RetentionHours> = fc.constantFrom(
        ...RETENTION_HOURS_OPTIONS,
      );
      fc.assert(
        fc.property(memberArb, (hours) => {
          expect(isValidRetention(hours)).toBe(true);
          // Every accepted member also lies within the 12h–7d window.
          expect(hours).toBeGreaterThanOrEqual(12);
          expect(hours).toBeLessThanOrEqual(168);
        }),
        { numRuns: 100 },
      );
    });

    it('rejects any integer that is not a member of the fixed set (out-of-set → false)', () => {
      // Arbitrary integers filtered to those outside the selectable set,
      // including values inside [12, 168] that are not exact members.
      const outOfSetArb = fc
        .integer({ min: -1000, max: 1000 })
        .filter((n) => !options.includes(n));
      fc.assert(
        fc.property(outOfSetArb, (hours) => {
          expect(isValidRetention(hours)).toBe(false);
        }),
        { numRuns: 100 },
      );
    });
  },
);
