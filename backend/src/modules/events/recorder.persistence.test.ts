import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';

import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import { EVENT_TYPES } from './eventTypes.js';
import {
  MAX_DESCRIPTION_LENGTH,
  _setEventClock,
  insertEvent,
  type RecordEventInput,
} from './recorder.js';

/**
 * DB-backed property tests for event persistence round-trip through the
 * recorder's awaitable `insertEvent` (Feature: event-tracing).
 *
 * Each property migrates one fresh temp SQLite DB via `testHelpers` and awaits
 * `insertEvent` directly for deterministic, non-fire-and-forget writes. A fixed
 * clock is installed per iteration via `_setEventClock` so the round-tripped
 * `createdAt` is comparable, and it is restored to real time in `afterEach`.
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

describe('recorder insertEvent persistence round-trip', () => {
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

  // **Feature: event-tracing, Property 1: For any recorded Trace_Event, reading
  // it back yields the same event type, creation timestamp, and short
  // description, and its identifier is unique across all recorded events.**
  //
  // **Validates: Requirements 1.1**
  it('round-trips event type, timestamp, and description; ids are unique', async () => {
    const client = db();

    await fc.assert(
      fc.asyncProperty(
        fc.array(recordEventInputArb, { minLength: 1, maxLength: 6 }),
        fc.date({
          min: new Date('1970-01-01T00:00:00.000Z'),
          max: new Date('9999-12-31T23:59:59.999Z'),
          noInvalidDate: true,
        }),
        async (inputs, when) => {
          // Deterministic timestamp for this iteration's inserts.
          const expectedCreatedAt = when.toISOString();
          _setEventClock(() => when);

          const insertedIds: number[] = [];

          for (const input of inputs) {
            // Snapshot rows before the insert to identify the newly added row.
            const before = await client.query.events.findMany({
              columns: { id: true },
            });
            const beforeIds = new Set(before.map((r) => r.id));

            await insertEvent(client, input);

            const after = await client.query.events.findMany();
            const inserted = after.find((r) => !beforeIds.has(r.id));
            expect(inserted).toBeDefined();

            // Read back explicitly by id to confirm the persisted row.
            const found = await client.query.events.findFirst({
              where: eq(schema.events.id, inserted!.id),
            });
            expect(found).toBeDefined();

            // The description is truncated to MAX_DESCRIPTION_LENGTH and is a
            // prefix of the input, so compare against the truncated expectation.
            const expectedDescription = input.description.slice(0, MAX_DESCRIPTION_LENGTH);

            expect(found!.eventType).toBe(input.type);
            expect(found!.description).toBe(expectedDescription);
            expect(found!.createdAt).toBe(expectedCreatedAt);

            insertedIds.push(inserted!.id);
          }

          // Identifiers are unique across all recorded events.
          const allRows = await client.query.events.findMany({ columns: { id: true } });
          const allIds = allRows.map((r) => r.id);
          expect(new Set(allIds).size).toBe(allIds.length);

          // And the ids we just inserted in this run are all distinct.
          expect(new Set(insertedIds).size).toBe(insertedIds.length);

          // Clean the table so iterations stay isolated on the shared DB.
          await client.delete(schema.events);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
