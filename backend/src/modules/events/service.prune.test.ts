import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';

import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import { EVENT_TYPES } from './eventTypes.js';
import { listEvents, MAX_EVENT_LIMIT, pruneEvents } from './service.js';

/**
 * DB-backed property test for pruning correctness of `pruneEvents`
 * (Feature: event-tracing).
 *
 * Each iteration migrates a fresh temp SQLite DB via `testHelpers`, inserts an
 * arbitrary set of events with varied `createdAt` timestamps directly into
 * `schema.events`, picks an arbitrary retention cutoff (`olderThan`), prunes,
 * and asserts the retention-window semantics: every retained event is within
 * the window (createdAt >= cutoff), nothing older than the cutoff remains, and
 * the returned deleted count equals the number of events older than the cutoff.
 *
 * Timestamps are fixed-length UTC ISO strings so lexical string comparison
 * matches chronological order (the same ordering `pruneEvents`' `<` predicate
 * relies on). The clock is untouched here because timestamps are inserted
 * explicitly rather than stamped by the recorder.
 */

const NUM_RUNS = 100;

/**
 * A small pool of fixed-length UTC ISO timestamps. Using a shared pool for both
 * event timestamps and the cutoff guarantees frequent boundary cases (an event
 * exactly equal to the cutoff, which must be retained since prune is strict `<`).
 */
const ISO_POOL = [
  '2024-01-01T00:00:00.000Z',
  '2024-01-01T00:00:00.001Z',
  '2024-06-15T12:30:00.000Z',
  '2025-03-20T08:00:00.000Z',
  '2025-07-01T00:00:00.000Z',
  '2025-12-31T23:59:59.999Z',
] as const;

/** An event row to insert, pairing a taxonomy event type with a pooled timestamp. */
const eventRowArb = fc.record({
  eventType: fc.constantFrom(...EVENT_TYPES),
  createdAt: fc.constantFrom(...ISO_POOL),
  description: fc.string(),
});

/** The retention cutoff, drawn from the same pool so boundary equality is exercised. */
const cutoffArb = fc.constantFrom(...ISO_POOL);

describe('pruneEvents retention-window correctness', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    ctx.cleanup();
  });

  function db() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created.db;
  }

  // **Feature: event-tracing, Property 11: For any set of Trace_Events and any
  // Retention_Window, after pruning every retained event has an age within the
  // window and no event older than the window remains.**
  //
  // **Validates: Requirements 8.1, 8.2, 8.4**
  it('retains exactly the events within the window and deletes only older ones', async () => {
    const client = db();

    await fc.assert(
      fc.asyncProperty(
        fc.array(eventRowArb, { minLength: 0, maxLength: 12 }),
        cutoffArb,
        async (rows, olderThan) => {
          // Insert the generated set with explicit, known createdAt values.
          if (rows.length > 0) {
            await client.insert(schema.events).values(rows);
          }

          const expectedOlder = rows.filter((r) => r.createdAt < olderThan).length;
          const expectedRetained = rows.length - expectedOlder;

          const deleted = await pruneEvents(client, olderThan);

          // (c) The returned deleted count equals the number older than cutoff.
          expect(deleted).toBe(expectedOlder);

          const remaining = await listEvents(client, { limit: MAX_EVENT_LIMIT });

          // (b) The count of remaining events equals the in-window count.
          expect(remaining.length).toBe(expectedRetained);

          // (a) Every remaining event is within the window (nothing older remains).
          for (const event of remaining) {
            expect(event.createdAt >= olderThan).toBe(true);
          }

          // Clean the table so iterations stay isolated on the shared DB.
          await client.delete(schema.events);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
