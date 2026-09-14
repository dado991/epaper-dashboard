import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';

import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import { EVENT_TYPES } from './eventTypes.js';
import { _setEventClock, insertEvent, type RecordEventInput } from './recorder.js';
import { listEvents, MAX_EVENT_LIMIT } from './service.js';

/**
 * DB-backed property test for most-recent-first ordering of `listEvents`
 * (Feature: event-tracing).
 *
 * Each iteration migrates a fresh temp SQLite DB via `testHelpers`, inserts an
 * arbitrary set of events with varied `createdAt` timestamps (driven through
 * the injectable clock via `_setEventClock` and awaited `insertEvent` for
 * determinism), then queries them back with a large enough limit and asserts
 * the returned array is sorted by `createdAt` descending with ties broken by
 * `id` descending. The clock is restored to real time in `afterEach`.
 */

const NUM_RUNS = 100;

/** An arbitrary valid recorder input drawing its type from the fixed taxonomy. */
const recordEventInputArb: fc.Arbitrary<RecordEventInput> = fc.record({
  type: fc.constantFrom(...EVENT_TYPES),
  description: fc.string(),
  deviceId: fc.option(fc.integer({ min: 1 }), { nil: undefined }),
  dashboardId: fc.option(fc.integer({ min: 1 }), { nil: undefined }),
  widgetId: fc.option(fc.integer({ min: 1 }), { nil: undefined }),
});

/**
 * An event to insert paired with the timestamp it should be stamped with.
 * Timestamps are intentionally drawn from a small pool so ties (identical
 * `createdAt`) occur frequently, exercising the `id`-descending tiebreak.
 */
const timestampedEventArb: fc.Arbitrary<{ input: RecordEventInput; when: Date }> = fc.record({
  input: recordEventInputArb,
  when: fc.constantFrom(
    new Date('2024-01-01T00:00:00.000Z'),
    new Date('2024-01-01T00:00:00.001Z'),
    new Date('2024-06-15T12:30:00.000Z'),
    new Date('2025-03-20T08:00:00.000Z'),
    new Date('2025-03-20T08:00:00.000Z'),
    new Date('2025-12-31T23:59:59.999Z'),
  ),
});

describe('listEvents most-recent-first ordering', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    // Restore the real clock so a fixed timestamp never leaks between tests.
    _setEventClock(() => new Date());
    ctx.cleanup();
  });

  function db() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created.db;
  }

  // **Feature: event-tracing, Property 12: For any set of stored Trace_Events, a
  // query returns them ordered from most recent to least recent by creation
  // timestamp.**
  //
  // **Validates: Requirements 9.1**
  it('returns events ordered by createdAt descending, ties broken by id descending', async () => {
    const client = db();

    await fc.assert(
      fc.asyncProperty(
        fc.array(timestampedEventArb, { minLength: 1, maxLength: 12 }),
        async (events) => {
          // Insert each event stamped with its own arbitrary timestamp so the
          // stored set has varied (and frequently tied) createdAt values.
          for (const { input, when } of events) {
            _setEventClock(() => when);
            await insertEvent(client, input);
          }

          // Query with a limit large enough to return every stored event.
          const result = await listEvents(client, { limit: MAX_EVENT_LIMIT });

          expect(result.length).toBe(events.length);

          // Assert most-recent-first: each row is not more recent than the row
          // before it, with ties (equal createdAt) broken by descending id.
          for (let i = 1; i < result.length; i++) {
            const prev = result[i - 1]!;
            const curr = result[i]!;
            if (prev.createdAt === curr.createdAt) {
              expect(prev.id).toBeGreaterThan(curr.id);
            } else {
              expect(prev.createdAt > curr.createdAt).toBe(true);
            }
          }

          // Clean the table so iterations stay isolated on the shared DB.
          await client.delete(schema.events);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
