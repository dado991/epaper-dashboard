import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  LAYOUT_TEMPLATES,
  LAYOUT_TEMPLATE_KEYS,
  type LayoutTemplateKey,
} from '../dashboards/layoutTemplates.js';
import {
  equalShareDividers,
  isAxisValid,
  isEqualShareAxis,
  MIN_TRACK_PERCENT,
  parseDividerPercentages,
  validateDividers,
  type DividerPercentages,
} from './dividers.js';

// ---------------------------------------------------------------------------
// Pure divider-helper tests — flexible-layouts spec, Task 1.
//
// Covers the design's Correctness Properties 6, 11, 12 (fast-check, >=100
// iterations) plus example/edge cases: 1x3 33.33 within equal-share tolerance,
// axis sum at the 0.01 boundary, [100] single-track axes, malformed JSON.
// ---------------------------------------------------------------------------

const NUM_RUNS = 200;

/** All seven base-preset keys as a fast-check arbitrary. */
const presetKeyArb: fc.Arbitrary<LayoutTemplateKey> = fc.constantFrom(...LAYOUT_TEMPLATE_KEYS);

/** The equal-share value for a track count. */
function share(trackCount: number): number {
  return 100 / trackCount;
}

// ---------------------------------------------------------------------------
// Property 6: Equal-share default is well-formed for every preset.
// Validates: Requirements 2.3
// ---------------------------------------------------------------------------

describe('equalShareDividers — Property 6: equal-share default is well-formed', () => {
  it('yields axis lengths matching the preset columns/rows, each track ~100/N, sum ~100', () => {
    fc.assert(
      fc.property(presetKeyArb, (key) => {
        const template = LAYOUT_TEMPLATES[key];
        const dp = equalShareDividers(key);

        // Lengths equal the preset's columns / rows.
        expect(dp.columnSizes).toHaveLength(template.columns);
        expect(dp.rowSizes).toHaveLength(template.rows);

        // Each track equals 100/trackCount within tolerance, each axis sums ~100.
        for (const sizes of [dp.columnSizes, dp.rowSizes]) {
          const expected = share(sizes.length);
          for (const p of sizes) {
            expect(Math.abs(p - expected)).toBeLessThanOrEqual(0.01);
          }
          const sum = sizes.reduce((a, b) => a + b, 0);
          expect(Math.abs(sum - 100)).toBeLessThanOrEqual(0.05);
        }

        // The equal-share detector must recognize its own default.
        expect(isEqualShareAxis(dp.columnSizes)).toBe(true);
        expect(isEqualShareAxis(dp.rowSizes)).toBe(true);

        // And validation must accept the seeded default.
        expect(validateDividers(key, dp)).toEqual({ ok: true });
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 11: Axis sum violations are rejected (helper level).
// Validates: Requirements 3.4, 4.5, 10.5
// ---------------------------------------------------------------------------

describe('validateDividers — Property 11: axis-sum violations are rejected', () => {
  it('rejects any Divider_Percentages whose axis sum deviates beyond tolerance', () => {
    fc.assert(
      fc.property(
        presetKeyArb,
        // Which axis to corrupt: 'col' or 'row'.
        fc.constantFrom('col' as const, 'row' as const),
        // A deviation large enough to exceed the widened sum tolerance (0.05)
        // while keeping each track >= the 10% minimum. Positive or negative.
        fc.oneof(
          fc.double({ min: 0.2, max: 60, noNaN: true }),
          fc.double({ min: -60, max: -0.2, noNaN: true }),
        ),
        (key, axis, delta) => {
          const dp = equalShareDividers(key);
          const target = axis === 'col' ? dp.columnSizes : dp.rowSizes;

          // Apply the deviation to the first track. Keep it >= the minimum so
          // this test isolates the *sum* violation (sub-minimum is Property 12).
          const first = target[0]!;
          const candidate = first + delta;
          fc.pre(candidate >= MIN_TRACK_PERCENT);
          target[0] = candidate;

          // Sanity: the axis now deviates from 100 beyond tolerance and is not
          // an equal-share axis (otherwise D4's equal-share exemption applies).
          const sum = target.reduce((a, b) => a + b, 0);
          fc.pre(Math.abs(sum - 100) > 0.05);
          fc.pre(!isEqualShareAxis(target, 0.01));

          const result = validateDividers(key, dp);
          expect(result.ok).toBe(false);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 12: Sub-minimum tracks are rejected (helper level).
// Validates: Requirements 3.5, 4.6, 10.5
// ---------------------------------------------------------------------------

describe('validateDividers — Property 12: sub-minimum tracks are rejected', () => {
  it('rejects any Divider_Percentages where a track is strictly below 10%', () => {
    fc.assert(
      fc.property(
        presetKeyArb,
        fc.constantFrom('col' as const, 'row' as const),
        // A sub-minimum value: strictly below MIN_TRACK_PERCENT and > 0.
        fc.double({ min: 0.01, max: MIN_TRACK_PERCENT - 0.01, noNaN: true }),
        (key, axis, subMin) => {
          const dp = equalShareDividers(key);
          const target = axis === 'col' ? dp.columnSizes : dp.rowSizes;

          // Only meaningful on a multi-track axis (a single `[100]` track can't
          // be made sub-minimum while the preset expects one track of 100).
          fc.pre(target.length >= 2);

          // Set first track sub-minimum, add the slack to the second so the sum
          // still reaches ~100 — isolating the sub-minimum violation.
          const first = target[0]!;
          const second = target[1]!;
          target[0] = subMin;
          target[1] = second + (first - subMin);

          const result = validateDividers(key, dp);
          expect(result.ok).toBe(false);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Example / edge cases.
// ---------------------------------------------------------------------------

describe('equalShareDividers — example defaults per preset', () => {
  it('stores the expected equal-share arrays for each preset', () => {
    expect(equalShareDividers('single')).toEqual({ columnSizes: [100], rowSizes: [100] });
    expect(equalShareDividers('2x1')).toEqual({ columnSizes: [50, 50], rowSizes: [100] });
    expect(equalShareDividers('1x2')).toEqual({ columnSizes: [100], rowSizes: [50, 50] });
    expect(equalShareDividers('1x3')).toEqual({
      columnSizes: [100],
      rowSizes: [33.33, 33.33, 33.33],
    });
    expect(equalShareDividers('2x2')).toEqual({ columnSizes: [50, 50], rowSizes: [50, 50] });
    expect(equalShareDividers('1large2small')).toEqual({
      columnSizes: [50, 50],
      rowSizes: [50, 50],
    });
    expect(equalShareDividers('2small1large')).toEqual({
      columnSizes: [50, 50],
      rowSizes: [50, 50],
    });
  });
});

describe('isEqualShareAxis — 1x3 33.33 within equal-share tolerance', () => {
  it('detects [33.33, 33.33, 33.33] as equal-share (|33.33 - 33.333..| = 0.0033 <= 0.01)', () => {
    expect(isEqualShareAxis([33.33, 33.33, 33.33])).toBe(true);
  });

  it('detects standard equal splits', () => {
    expect(isEqualShareAxis([100])).toBe(true);
    expect(isEqualShareAxis([50, 50])).toBe(true);
    expect(isEqualShareAxis([25, 25, 25, 25])).toBe(true);
  });

  it('rejects a clearly unequal axis', () => {
    expect(isEqualShareAxis([60, 40])).toBe(false);
    expect(isEqualShareAxis([33.3, 33.3, 33.4])).toBe(false);
  });

  it('treats an empty axis as not equal-share', () => {
    expect(isEqualShareAxis([])).toBe(false);
  });

  it('validateDividers accepts the seeded 1x3 default', () => {
    expect(validateDividers('1x3', equalShareDividers('1x3'))).toEqual({ ok: true });
  });
});

describe('isAxisValid — sum at the 0.01 boundary', () => {
  it('accepts a sum exactly at +0.01 of 100', () => {
    // 50 + 50.01 = 100.01, |100.01 - 100| = 0.01 (<= tol).
    expect(isAxisValid([50, 50.01], 2)).toBe(true);
  });

  it('accepts a sum exactly at -0.01 of 100', () => {
    expect(isAxisValid([50, 49.99], 2)).toBe(true);
  });

  it('rejects a sum just beyond the 0.01 boundary', () => {
    // 50 + 50.02 = 100.02, |100.02 - 100| = 0.02 (> tol).
    expect(isAxisValid([50, 50.02], 2)).toBe(false);
  });

  it('rejects a track-count mismatch', () => {
    expect(isAxisValid([50, 50], 3)).toBe(false);
  });

  it('rejects a non-positive track', () => {
    expect(isAxisValid([0, 100], 2)).toBe(false);
    expect(isAxisValid([-10, 110], 2)).toBe(false);
  });
});

describe('isAxisValid — seeded equal-share defaults', () => {
  it('accepts the rounded 3-track default whose sum is 99.99', () => {
    expect(isAxisValid([33.33, 33.33, 33.33], 3)).toBe(true);
  });
  it('accepts the seeded default axes of every base preset', () => {
    for (const key of LAYOUT_TEMPLATE_KEYS) {
      const template = LAYOUT_TEMPLATES[key];
      const { columnSizes, rowSizes } = equalShareDividers(key);
      expect(isAxisValid(columnSizes, template.columns), `${key} columns`).toBe(true);
      expect(isAxisValid(rowSizes, template.rows), `${key} rows`).toBe(true);
    }
  });
  it('still rejects a sum that is off and not an equal share', () => {
    expect(isAxisValid([33, 33, 33], 3)).toBe(false);
    expect(isAxisValid([40, 40, 40], 3)).toBe(false);
  });
});

describe('validateDividers — [100] single-track axes', () => {
  it('accepts single as [100]/[100]', () => {
    expect(validateDividers('single', { columnSizes: [100], rowSizes: [100] })).toEqual({
      ok: true,
    });
  });

  it('accepts valid non-equal splits that sum to 100 with each track >= 10', () => {
    expect(validateDividers('2x1', { columnSizes: [60, 40], rowSizes: [100] })).toEqual({
      ok: true,
    });
  });

  it('rejects a single-track axis that is not 100', () => {
    const result = validateDividers('single', { columnSizes: [90], rowSizes: [100] });
    expect(result.ok).toBe(false);
  });

  it('rejects a wrong-length axis', () => {
    const result = validateDividers('single', { columnSizes: [50, 50], rowSizes: [100] });
    expect(result.ok).toBe(false);
  });
});

describe('parseDividerPercentages — malformed JSON and shape mismatches', () => {
  it('round-trips a well-formed JSON blob', () => {
    const dp: DividerPercentages = { columnSizes: [50, 50], rowSizes: [100] };
    expect(parseDividerPercentages(JSON.stringify(dp))).toEqual(dp);
  });

  it('returns null on malformed JSON', () => {
    expect(parseDividerPercentages('not json')).toBeNull();
    expect(parseDividerPercentages('{ columnSizes: ')).toBeNull();
    expect(parseDividerPercentages('')).toBeNull();
  });

  it('returns null when the shape is wrong', () => {
    expect(parseDividerPercentages('null')).toBeNull();
    expect(parseDividerPercentages('42')).toBeNull();
    expect(parseDividerPercentages('[50, 50]')).toBeNull();
    expect(parseDividerPercentages('{"columnSizes":[50,50]}')).toBeNull();
    expect(parseDividerPercentages('{"columnSizes":"50","rowSizes":[100]}')).toBeNull();
    expect(parseDividerPercentages('{"columnSizes":[50,"x"],"rowSizes":[100]}')).toBeNull();
  });

  it('any serialized valid DividerPercentages parses back equal (round-trip property)', () => {
    fc.assert(
      fc.property(
        fc.record({
          columnSizes: fc.array(fc.double({ min: 1, max: 100, noNaN: true }), {
            minLength: 1,
            maxLength: 4,
          }),
          rowSizes: fc.array(fc.double({ min: 1, max: 100, noNaN: true }), {
            minLength: 1,
            maxLength: 4,
          }),
        }),
        (dp) => {
          expect(parseDividerPercentages(JSON.stringify(dp))).toEqual(dp);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
