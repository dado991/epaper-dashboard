import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  SNAP_STEP,
  MIN_REGION_SIZE,
  MAX_REGION_SIZE,
  snap,
  clamp,
  complement,
  applyDrag,
  applyNumericEntry,
  proposeDefaultName,
} from './dividerMath';

/**
 * Pure divider-editor math tests.
 *
 * Property 23 (snap/clamp/complement invariants) and Property 24 (proposed
 * default name is distinct from existing names) are covered via fast-check on
 * the pure helpers; the `SNAP_STEP === 5` example (5.6) is a direct assertion.
 *
 * Validates: Requirements 5.3, 5.4, 5.5, 5.6, 5.7, 5.9, 5.10
 */

describe('dividerMath constants', () => {
  it('defines SNAP_STEP as 5 percent (Example 5.6)', () => {
    expect(SNAP_STEP).toBe(5);
  });

  it('defines MIN_REGION_SIZE as 10 and MAX_REGION_SIZE as 90', () => {
    expect(MIN_REGION_SIZE).toBe(10);
    expect(MAX_REGION_SIZE).toBe(90);
  });
});

describe('Property 23: snap/clamp/complement invariants (Req 5.3, 5.5, 5.7)', () => {
  // Raw dragged percentages span well beyond [0, 100] to exercise clamping at
  // both boundaries (a drag can overshoot the editor rectangle).
  const rawPercent = fc.double({ min: -50, max: 150, noNaN: true });

  it('snaps to the nearest multiple of SNAP_STEP before clamping (5.5)', () => {
    fc.assert(
      fc.property(rawPercent, (raw) => {
        const snapped = snap(raw);
        // `+ 0` normalizes a possible `-0` (from rounding a small negative) so
        // the structural check uses +0, not Object.is(-0, +0).
        expect((snapped % SNAP_STEP) + 0).toBe(0);
      }),
      { numRuns: 200 },
    );
  });

  it('applyDrag clamps both tracks into [10, 90] (5.7)', () => {
    fc.assert(
      fc.property(rawPercent, (raw) => {
        const { value, complement: comp } = applyDrag(raw);
        expect(value).toBeGreaterThanOrEqual(MIN_REGION_SIZE);
        expect(value).toBeLessThanOrEqual(MAX_REGION_SIZE);
        expect(comp).toBeGreaterThanOrEqual(MIN_REGION_SIZE);
        expect(comp).toBeLessThanOrEqual(MAX_REGION_SIZE);
      }),
      { numRuns: 200 },
    );
  });

  it('applyDrag sets the complementary track so the pair sums to 100 (5.3)', () => {
    fc.assert(
      fc.property(rawPercent, (raw) => {
        const { value, complement: comp } = applyDrag(raw);
        expect(value + comp).toBe(100);
      }),
      { numRuns: 200 },
    );
  });

  it('applyDrag result is also snapped (snap-before-clamp keeps multiples)', () => {
    fc.assert(
      fc.property(rawPercent, (raw) => {
        const { value } = applyDrag(raw);
        // 10 and 90 are themselves multiples of 5, so clamping preserves the step.
        expect(value % SNAP_STEP).toBe(0);
      }),
      { numRuns: 200 },
    );
  });

  it('holds at the boundary when a drag would push a track below the minimum (5.7)', () => {
    // Any raw below the min clamps to exactly MIN_REGION_SIZE (complement 90);
    // any raw above the max clamps to MAX_REGION_SIZE (complement 10).
    fc.assert(
      fc.property(fc.double({ min: -50, max: 150, noNaN: true }), (raw) => {
        const { value, complement: comp } = applyDrag(raw);
        if (snap(raw) < MIN_REGION_SIZE) {
          expect(value).toBe(MIN_REGION_SIZE);
          expect(comp).toBe(MAX_REGION_SIZE);
        } else if (snap(raw) > MAX_REGION_SIZE) {
          expect(value).toBe(MAX_REGION_SIZE);
          expect(comp).toBe(MIN_REGION_SIZE);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('complement is an involution summing to 100', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 100, noNaN: true }), (v) => {
        expect(complement(v) + v).toBe(100);
        expect(complement(complement(v))).toBeCloseTo(v, 10);
      }),
      { numRuns: 200 },
    );
  });

  it('clamp holds values inside [10, 90] and pins out-of-range values to the boundary', () => {
    fc.assert(
      fc.property(fc.double({ min: -50, max: 150, noNaN: true }), (v) => {
        const c = clamp(v);
        expect(c).toBeGreaterThanOrEqual(MIN_REGION_SIZE);
        expect(c).toBeLessThanOrEqual(MAX_REGION_SIZE);
        if (v >= MIN_REGION_SIZE && v <= MAX_REGION_SIZE) {
          expect(c).toBe(v);
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe('applyNumericEntry (Req 5.4, 5.10)', () => {
  it('accepts in-range values and sets the complement to 100 − value (5.4)', () => {
    fc.assert(
      fc.property(fc.integer({ min: MIN_REGION_SIZE, max: MAX_REGION_SIZE }), (v) => {
        const result = applyNumericEntry(v);
        expect(result.valid).toBe(true);
        if (result.valid) {
          expect(result.pair.value).toBe(v);
          expect(result.pair.value + result.pair.complement).toBe(100);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('rejects out-of-range numeric entries (5.10)', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -1000, max: MIN_REGION_SIZE - 1 }),
          fc.integer({ min: MAX_REGION_SIZE + 1, max: 1000 }),
        ),
        (v) => {
          expect(applyNumericEntry(v).valid).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('rejects empty and non-numeric string entries (5.10)', () => {
    for (const bad of ['', '   ', 'abc', '12px', 'NaN', '1e', '--5']) {
      expect(applyNumericEntry(bad).valid).toBe(false);
    }
    expect(applyNumericEntry(NaN).valid).toBe(false);
    expect(applyNumericEntry(Infinity).valid).toBe(false);
  });

  it('accepts numeric strings within range', () => {
    const result = applyNumericEntry(' 25 ');
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.pair.value).toBe(25);
      expect(result.pair.complement).toBe(75);
    }
  });
});

describe('Property 24: proposed default name is distinct from existing names (Req 5.9)', () => {
  it('never returns a name already present in the existing set', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.trim().length > 0),
        fc.array(fc.string({ maxLength: 20 }), { maxLength: 30 }),
        (label, existing) => {
          const proposed = proposeDefaultName(label, existing);
          expect(existing).not.toContain(proposed);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('returns the base label when it is not taken', () => {
    expect(proposeDefaultName('2x2 Grid', ['Single', 'Columns'])).toBe('2x2 Grid');
  });

  it('appends an incrementing counter past every collision', () => {
    const existing = ['Single', 'Single 2', 'Single 3'];
    expect(proposeDefaultName('Single', existing)).toBe('Single 4');
  });

  it('stays distinct even when the whole dense counter range is taken', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 50 }), (n) => {
        const label = 'Layout';
        const existing = [label, ...Array.from({ length: n }, (_, i) => `${label} ${i + 2}`)];
        const proposed = proposeDefaultName(label, existing);
        expect(existing).not.toContain(proposed);
      }),
      { numRuns: 100 },
    );
  });

  it('falls back to a non-empty name for a blank base label', () => {
    expect(proposeDefaultName('   ', []).length).toBeGreaterThan(0);
  });
});
