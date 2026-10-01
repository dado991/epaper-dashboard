import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CURRENT_BACKUP_FORMAT_VERSION, type LogicalData } from './format.js';
import { MissingTransformError, transformToCurrent, type TransformFn } from './transform.js';

// ---------------------------------------------------------------------------
// Transform registry tests — backup-restore spec, Task 4.1.
//
// Validates: Requirements 7.1, 7.2, 7.3, 7.4
//
// The transform registry brings a backup's LogicalData forward from the version
// it was written at to CURRENT_BACKUP_FORMAT_VERSION by composing a chain of
// pure n -> n+1 transforms. At v1 the registry is empty, so a current-version
// backup passes through unchanged (identity, Req 7.2). An older version with no
// registered path is a missing-link error (Req 7.4). Transforms must be pure
// and never mutate their input (Req 7.3).
//
// Composition (Req 7.1) is exercised via `composeChain` — a stand-alone
// re-implementation of the same fold over an arbitrary registry — proving the
// chain semantics the real `transformToCurrent` relies on. `transformToCurrent`
// itself is tested against the real (empty-at-v1) registry.
// ---------------------------------------------------------------------------

/** A minimal empty LogicalData payload (all tables empty). */
function emptyData(): LogicalData {
  return {
    settings: [],
    appConfig: [],
    dashboards: [],
    widgets: [],
    devices: [],
    devicePages: [],
    dashboardWidgets: [],
    schedules: [],
    events: [],
  };
}

/**
 * Stand-alone composition of a transform chain `fromVersion -> ... -> target`,
 * identical in semantics to `transformToCurrent` but parameterized on an
 * arbitrary registry + target so composition and missing-link behavior can be
 * proven without touching the (empty-at-v1) production registry.
 */
function composeChain(
  data: LogicalData,
  fromVersion: number,
  target: number,
  registry: Record<number, TransformFn>,
): LogicalData {
  let current = data;
  for (let version = fromVersion; version < target; version++) {
    const transform = registry[version];
    if (!transform) throw new MissingTransformError(version);
    current = transform(current);
  }
  return current;
}

describe('transformToCurrent — identity at the current version (Req 7.2)', () => {
  it('returns the same data reference unchanged when fromVersion is current', () => {
    const data = emptyData();
    const result = transformToCurrent(data, CURRENT_BACKUP_FORMAT_VERSION);
    expect(result).toBe(data);
  });

  it('does not mutate the input and preserves all rows for a current-version backup', () => {
    const data = emptyData();
    data.dashboards.push({ id: 1 } as LogicalData['dashboards'][number]);
    const before = JSON.parse(JSON.stringify(data)) as LogicalData;

    const result = transformToCurrent(data, CURRENT_BACKUP_FORMAT_VERSION);

    expect(result).toEqual(before);
    expect(data).toEqual(before);
  });
});

describe('transformToCurrent — missing link (Req 7.4)', () => {
  it('throws MissingTransformError for a version below 1 (empty registry at v1)', () => {
    // fromVersion 0 needs a 0 -> 1 transform; the production registry is empty.
    expect(() => transformToCurrent(emptyData(), 0)).toThrow(MissingTransformError);
  });

  it('surfaces the specific missing step on the error', () => {
    try {
      transformToCurrent(emptyData(), 0);
      expect.unreachable('expected a MissingTransformError');
    } catch (err) {
      expect(err).toBeInstanceOf(MissingTransformError);
      expect((err as MissingTransformError).missingStep).toBe(0);
    }
  });
});

describe('transform chain composition (Req 7.1, 7.3)', () => {
  it('composes a stubbed 0 -> 1 transform to reach the target', () => {
    const tagged: TransformFn = (d) => ({
      ...d,
      appConfig: [{ key: 'transformed', value: 'yes' } as LogicalData['appConfig'][number]],
    });
    const registry: Record<number, TransformFn> = { 0: tagged };

    const result = composeChain(emptyData(), 0, 1, registry);

    expect(result.appConfig).toEqual([{ key: 'transformed', value: 'yes' }]);
  });

  it('applies each step in order across a multi-step chain', () => {
    const appendStep =
      (n: number): TransformFn =>
      (d) => ({
        ...d,
        appConfig: [
          ...d.appConfig,
          { key: `step-${n}`, value: String(n) } as LogicalData['appConfig'][number],
        ],
      });
    const registry: Record<number, TransformFn> = { 1: appendStep(1), 2: appendStep(2) };

    const result = composeChain(emptyData(), 1, 3, registry);

    expect(result.appConfig.map((c) => c.key)).toEqual(['step-1', 'step-2']);
  });

  it('throws MissingTransformError at the first gap in the chain', () => {
    const registry: Record<number, TransformFn> = { 1: (d) => d }; // 2 -> 3 missing
    expect(() => composeChain(emptyData(), 1, 3, registry)).toThrow(MissingTransformError);
    try {
      composeChain(emptyData(), 1, 3, registry);
    } catch (err) {
      expect((err as MissingTransformError).missingStep).toBe(2);
    }
  });

  it('property: a complete chain of pure transforms never mutates the input', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 6 }), fc.integer({ min: 1, max: 6 }), (from, span) => {
        const target = from + span;
        // A registry with an identity transform for every step in [from, target).
        const registry: Record<number, TransformFn> = {};
        for (let v = from; v < target; v++) registry[v] = (d) => ({ ...d });

        const data = emptyData();
        const before = JSON.parse(JSON.stringify(data)) as LogicalData;
        const result = composeChain(data, from, target, registry);

        // Input untouched (purity, Req 7.3) and payload preserved by identity.
        expect(data).toEqual(before);
        expect(result).toEqual(before);
      }),
    );
  });

  it('property: a chain with any gap throws MissingTransformError (Req 7.4)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 2, max: 6 }), (from, span) => {
        const target = from + span;
        const gapAt = from + Math.floor(span / 2); // some step strictly inside the chain
        const registry: Record<number, TransformFn> = {};
        for (let v = from; v < target; v++) {
          if (v !== gapAt) registry[v] = (d) => d;
        }
        expect(() => composeChain(emptyData(), from, target, registry)).toThrow(
          MissingTransformError,
        );
      }),
    );
  });
});
